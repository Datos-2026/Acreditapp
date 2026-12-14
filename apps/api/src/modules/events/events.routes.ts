import { Router } from "express";
import bcrypt from "bcrypt";
import { z } from "zod";
import * as XLSX from "xlsx";
import type { EventReportAiAnalysis } from "@gcba/shared";
import { normalizeCuil, manualPersonSchema, parseManualDocument, isValidCuil, dniFromCuil, normalizeDni, syntheticCuilFromDni, displayPersonDocument, documentColumnLabel } from "@gcba/shared";
import { EventKind, EventPersonStatus, EventStatus, Prisma, UserRole } from "../../prisma-exports";
import { prisma } from "../../lib/prisma";
import { requireAuth } from "../../middlewares/auth";
import { rejectInformadorExceptReportRead } from "../../middlewares/informador-scope";
import { requireRoles } from "../../middlewares/rbac";
import { validateBody } from "../../middlewares/validate";
import { createAuditLog } from "../../lib/audit";
import { logger } from "../../lib/logger";
import { AppError } from "../../middlewares/error-handler";
import { ensureEventAccess } from "./event-access";
import { archiveEventToSheets, isArchiveEventToSheetsError, isEligibleForAcreditadosMysqlDump } from "./archive-closed-events";
import { syncClosedEventToBase } from "../base-acreditados/sync";
import { shouldSyncToBaseOnStatusChange } from "../base-acreditados/policy";
import {
  assertEventKindForRole,
  assertRoleCanCreateEventKind,
  eventsListWhere,
  isSuperAdmin,
  VECINOS_CREATABLE_ROLES
} from "./event-kind-access";
import { ensureNotAlreadyAccredited, extraDataWithoutMesa } from "./event-logic";
import { mesasActive, normalizeEventFeatures, googleSheetsActive } from "./event-features-logic";
import { buildEventReportPayload } from "../reports/build-event-report";
import { runGeminiEventAnalysis } from "../reports/gemini-event-analysis";
import { pickDirectoryEmail, toDirectoryPersonDto } from "../directory/directory-logic";
import { toVecinoDirectoryPersonDto } from "../directory/vecino-directory-logic";
import {
  buildDirectoryLookupMap,
  buildTwoSheetsXlsxBuffer,
  personExportInclude as twoSheetsPersonInclude
} from "./two-sheets-export";
import {
  getMesaStats,
  mergeMesaIntoExtraData,
  mesaLabel,
  parseMesaNumber
} from "./mesa-assignment";
import { getVecinoSheetError } from "./google-sheets-sync";
import {
  ACREDITADOS_MYSQL_MARKER,
  buildAcreditadosMysqlXlsxBuffer,
  fetchAcreditadosMysqlRows,
  formatMysqlError,
  isAcreditadosMysqlConfigured,
  isValidAcreditadosTableName,
  syncEventToAcreditadosMysql
} from "./acreditados-mysql";

const router = Router();
router.use(requireAuth);
router.use(rejectInformadorExceptReportRead);

function authIsSuperAdmin(role: string): boolean {
  return isSuperAdmin(role);
}

async function ensureAccess(eventId: string, userId: string, role: string): Promise<void> {
  await ensureEventAccess(eventId, userId, authIsSuperAdmin(role), role);
}

const PERSON_EXPORT_HEADER = [
  "CUIL",
  "Apellido",
  "Nombre",
  "DNI",
  "Email",
  "Telefono",
  "Ministerio",
  "Rol",
  "Origen_inscripcion",
  "Fuera_de_base",
  "Acreditado_el",
  "Acreditado_por",
  "Notas_acreditacion",
  "Notas_evento"
] as const;

const personExportInclude = {
  person: true,
  accreditedByUser: { select: { name: true, email: true } }
} as const;

type EventPersonExportRow = Prisma.EventPersonGetPayload<{ include: typeof personExportInclude }>;

function mapEventPersonToExportRow(r: EventPersonExportRow, eventKind: EventKind): string[] {
  const origen = r.source === "manual" ? "manual" : "importado";
  const fueraDeBase = r.source === "manual" ? "si" : "no";
  const accAt = r.accreditedAt
    ? new Date(r.accreditedAt).toLocaleString("es-AR", { dateStyle: "short", timeStyle: "short" })
    : "";
  const by = r.accreditedByUser?.name ?? r.accreditedByUser?.email ?? "";
  return [
    displayPersonDocument(r.person, eventKind),
    r.person.lastName,
    r.person.firstName,
    r.person.dni ?? "",
    r.person.email ?? "",
    r.person.phone ?? "",
    r.person.company ?? "",
    r.person.position ?? "",
    origen,
    fueraDeBase,
    accAt,
    by,
    r.accreditationNotes ?? "",
    r.eventNotes ?? ""
  ];
}

function buildPersonExportXlsxBuffer(sheetName: string, dataRows: string[][], eventKind: EventKind): Buffer {
  const header: string[] = [...PERSON_EXPORT_HEADER];
  header[0] = documentColumnLabel(eventKind);
  const sheet = XLSX.utils.aoa_to_sheet([header, ...dataRows]);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, sheetName);
  return XLSX.write(workbook, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

const eventSchema = z.object({
  name: z.string().min(3),
  description: z.string().optional().nullable(),
  startAt: z.string().datetime(),
  endAt: z.string().datetime(),
  location: z.string().optional().nullable(),
  status: z.nativeEnum(EventStatus).default(EventStatus.draft),
  kind: z.enum(["gcba", "vecinos"]).default("gcba"),
  enableMesas: z.boolean().default(false),
  enableNotes: z.boolean().default(false),
  enableGoogleSheets: z.boolean().default(false),
  enableReferentes: z.boolean().default(false),
  mesaCount: z.number().int().min(1).max(99).optional().nullable(),
  googleSheetName: z.string().max(100).optional().nullable()
});

const eventPatchSchema = z.object({
  name: z.string().min(3).optional(),
  description: z.string().optional().nullable(),
  startAt: z.string().datetime().optional(),
  endAt: z.string().datetime().optional(),
  location: z.string().optional().nullable(),
  status: z.nativeEnum(EventStatus).optional(),
  kind: z.enum(["gcba", "vecinos"]).optional(),
  enableMesas: z.boolean().optional(),
  enableNotes: z.boolean().optional(),
  enableGoogleSheets: z.boolean().optional(),
  enableReferentes: z.boolean().optional(),
  mesaCount: z.number().int().min(1).max(99).optional().nullable(),
  googleSheetName: z.string().max(100).optional().nullable()
});

const eventNotesBodySchema = z.object({
  eventNotes: z.string().optional().nullable()
});

const meetingMinutesBodySchema = z.object({
  meetingMinutes: z.string().optional().nullable()
});

const vecinosMesaConfigSchema = z.object({
  mesaCount: z.number().int().min(1).max(99)
});

const accreditBodySchema = z.object({
  notes: z.string().optional().nullable(),
  mesa: z.coerce.number().int().min(1).max(99).optional()
});

const assignUsersSchema = z.object({
  userIds: z.array(z.string())
});

const manualFromDirectorySchema = z
  .object({
    cuilNormalized: z.string().optional(),
    dni: z.string().optional()
  })
  .refine((data) => Boolean(data.cuilNormalized || data.dni), {
    message: "Se requiere CUIL o DNI"
  });

const createEventStaffUserSchema = z.object({
  name: z.string().min(2),
  email: z.string().email(),
  password: z.string().min(8, "Contraseña mínima de 8 caracteres"),
  role: z.enum([
    UserRole.ADMIN_EVENTO,
    UserRole.ACREDITADOR,
    UserRole.LECTURA,
    UserRole.INFORMADOR
  ])
});

const ACCREDIT_ROLES = ["SUPERADMIN", "ADMIN_EVENTO", "ADMIN_VECINOS", "ACREDITADOR"] as const;
const MANAGE_EVENT_ROLES = ["SUPERADMIN", "ADMIN_EVENTO", "ADMIN_VECINOS"] as const;

function slugFromEventName(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, "-")
    .replace(/[^\w-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/** Sufijo legible derivado del nombre del evento para incluir en nombres de archivo. */
function fileSuffixFromEvent(event: { slug?: string | null; name?: string | null } | null): string {
  if (!event) return "evento";
  const base = (event.slug && event.slug.length > 0 ? event.slug : slugFromEventName(event.name ?? "")) || "evento";
  return base.slice(0, 60) || "evento";
}

/** Lanza 409 si el evento ya está cerrado/archivado; usado para impedir acreditar después de cerrar. */
async function assertEventAcceptingAccreditations(eventId: string): Promise<void> {
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: { status: true }
  });
  if (!event) {
    throw new AppError("Evento no encontrado", 404);
  }
  if (event.status === EventStatus.closed || event.status === EventStatus.archived) {
    throw new AppError(
      "La acreditación del evento está cerrada. Reabrila desde Configuración para volver a acreditar.",
      409
    );
  }
}

function acreditadosStatsFields(event: {
  googleSheetName?: string | null;
  status?: EventStatus | string | null;
  closedAt?: Date | string | null;
  archivedToSheetsAt?: Date | null;
}) {
  const eligible = isEligibleForAcreditadosMysqlDump({
    status: event.status ?? EventStatus.draft,
    closedAt: event.closedAt ?? null,
    archivedToSheetsAt: event.archivedToSheetsAt ?? null
  });
  const tableName =
    eligible && isValidAcreditadosTableName(event.googleSheetName) ? event.googleSheetName!.trim() : null;
  return {
    googleSheetName: tableName,
    googleSheetUrl: null as string | null
  };
}

function googleSheetsResponseFields(event: {
  enableGoogleSheets?: boolean | null;
  googleSheetName?: string | null;
  googleSpreadsheetId?: string | null;
  archivedToSheetsAt?: Date | null;
  closedAt?: Date | string | null;
  status?: EventStatus | string | null;
}) {
  const dataOffloaded = Boolean(event.archivedToSheetsAt) || event.status === EventStatus.archived;
  const canDownloadAcreditadosBase = isEligibleForAcreditadosMysqlDump({
    status: event.status ?? EventStatus.draft,
    closedAt: event.closedAt ?? null,
    archivedToSheetsAt: event.archivedToSheetsAt ?? null
  });
  const tableName =
    canDownloadAcreditadosBase && isValidAcreditadosTableName(event.googleSheetName)
      ? event.googleSheetName!.trim()
      : null;
  return {
    googleSheetName: tableName,
    googleSpreadsheetId: tableName ? ACREDITADOS_MYSQL_MARKER : null,
    googleSheetUrl: null,
    dataOffloaded,
    canDownloadAcreditadosBase
  };
}

function mapEventListItem(
  event: { _count: { eventPeople: number }; eventPeople: Array<{ id: string }> } & Record<string, unknown>
) {
  return {
    ...event,
    totalPeople: event._count.eventPeople,
    accreditedPeople: event.eventPeople.length,
    ...googleSheetsResponseFields({
      enableGoogleSheets: event.enableGoogleSheets as boolean | null | undefined,
      googleSheetName: event.googleSheetName as string | null | undefined,
      googleSpreadsheetId: event.googleSpreadsheetId as string | null | undefined,
      archivedToSheetsAt: event.archivedToSheetsAt as Date | null | undefined,
      closedAt: event.closedAt as Date | null | undefined,
      status: event.status as EventStatus | string | null | undefined
    })
  };
}

router.get("/", async (req, res, next) => {
  try {
    const where = eventsListWhere(req.auth!.id, req.auth!.role);
    const events = await prisma.event.findMany({
      where,
      include: {
        _count: {
          select: { eventPeople: true }
        },
        eventPeople: {
          where: { status: EventPersonStatus.accredited },
          select: { id: true }
        }
      },
      orderBy: { startAt: "desc" }
    });
    res.json(events.map(mapEventListItem));
  } catch (error) {
    next(error);
  }
});

router.post(
  "/",
  requireRoles("SUPERADMIN", "ADMIN_EVENTO", "ADMIN_VECINOS"),
  validateBody(eventSchema),
  async (req, res, next) => {
  try {
    const kind = (req.body.kind ?? "gcba") as EventKind;
    assertRoleCanCreateEventKind(req.auth!.role, kind);

    const enableGoogleSheets = Boolean(req.body.enableGoogleSheets);
    const initialStatus = req.body.status ?? EventStatus.draft;

    const features = normalizeEventFeatures({
      enableMesas: req.body.enableMesas,
      enableNotes: req.body.enableNotes,
      enableReferentes: req.body.enableReferentes,
      mesaCount: req.body.mesaCount
    });

    const event = await prisma.event.create({
      data: {
        name: req.body.name,
        description: req.body.description ?? null,
        startAt: req.body.startAt,
        endAt: req.body.endAt,
        location: req.body.location ?? null,
        status: initialStatus,
        kind,
        slug: slugFromEventName(req.body.name),
        googleSheetName: null,
        googleSpreadsheetId: null,
        enableGoogleSheets,
        closedAt: initialStatus === EventStatus.closed ? new Date() : null,
        ...features
      }
    });
    if (req.auth!.role === UserRole.ADMIN_VECINOS || req.auth!.role === UserRole.ADMIN_EVENTO) {
      await prisma.eventUser.create({
        data: { eventId: event.id, userId: req.auth!.id }
      });
    }
    await createAuditLog({
      req,
      action: "event.create",
      entityType: "event",
      entityId: event.id
    });
    if (initialStatus === EventStatus.closed) {
      void syncClosedEventToBase(event.id).catch((err) => {
        logger.error({ err, eventId: event.id }, "El evento cerrado no pudo sincronizarse a BASE_ACREDITADOS");
      });
    }
    res.status(201).json({
      ...event,
      ...googleSheetsResponseFields(event)
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      next(new AppError("Ya existe un evento con ese nombre o identificador", 409));
      return;
    }
    next(error);
  }
});

/** XLSX de acreditados. ?manualOnly=true → solo manual (fuera de base). ?importedOnly=true → solo desde base importada. */
router.get("/:id/export/accredited", async (req, res, next) => {
  try {
    await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
    const manualOnly = String(req.query.manualOnly ?? "false") === "true";
    const importedOnly = String(req.query.importedOnly ?? "false") === "true";

    if (manualOnly && importedOnly) {
      res.status(400).json({ message: "No usar manualOnly e importedOnly a la vez" });
      return;
    }

    const sourceFilter =
      manualOnly ? ({ source: "manual" as const } as const)
      : importedOnly ? ({ source: "imported" as const } as const)
      : ({} as const);

    const [event, rows] = await Promise.all([
      prisma.event.findUnique({ where: { id: req.params.id }, select: { slug: true, name: true, kind: true } }),
      prisma.eventPerson.findMany({
        where: {
          eventId: req.params.id,
          status: EventPersonStatus.accredited,
          ...sourceFilter
        },
        include: personExportInclude,
        orderBy: [{ accreditedAt: "desc" }, { updatedAt: "desc" }]
      })
    ]);

    const dataRows = rows.map((row) => mapEventPersonToExportRow(row, event!.kind));

    const suffix = fileSuffixFromEvent(event);
    const filename = manualOnly
      ? `acreditados-fuera-de-base__${suffix}.xlsx`
      : importedOnly
        ? `acreditados-desde-base__${suffix}.xlsx`
        : `acreditados-todos__${suffix}.xlsx`;

    const buffer = buildPersonExportXlsxBuffer("Acreditados", dataRows, event!.kind);

    await createAuditLog({
      req,
      action: "event.export.accredited",
      entityType: "event",
      entityId: req.params.id,
      metadata: { manualOnly, importedOnly, rows: rows.length, format: "xlsx" }
    });

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(buffer);
  } catch (error) {
    next(error);
  }
});

/** XLSX con hojas ACREDITADOS y FUERA DE BASE (columnas dotación + operativas). */
router.get("/:id/export/two-sheets", async (req, res, next) => {
  try {
    await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);

    const [event, accreditedRows] = await Promise.all([
      prisma.event.findUnique({ where: { id: req.params.id }, select: { slug: true, name: true } }),
      prisma.eventPerson.findMany({
        where: {
          eventId: req.params.id,
          status: EventPersonStatus.accredited
        },
        include: twoSheetsPersonInclude,
        orderBy: [{ accreditedAt: "desc" }, { updatedAt: "desc" }]
      })
    ]);

    const fueraDeBaseRows = accreditedRows.filter((r) => r.source === "manual");

    /** Lookup del directorio solo para las filas de FUERA DE BASE (la hoja ACREDITADOS no lleva columnas de dotación). */
    const cuils = [...new Set(fueraDeBaseRows.map((r) => r.person.cuilNormalized))];
    const dnis = [
      ...new Set(
        fueraDeBaseRows.map((r) => r.person.dni).filter((d): d is string => Boolean(d))
      )
    ];

    const directoryRows = await prisma.directoryPerson.findMany({
      where: {
        OR: [
          { cuilNormalized: { in: cuils } },
          ...(dnis.length > 0 ? [{ dni: { in: dnis } }] : [])
        ]
      }
    });
    const directoryMap = buildDirectoryLookupMap(directoryRows);
    const buffer = buildTwoSheetsXlsxBuffer(accreditedRows, fueraDeBaseRows, directoryMap);

    await createAuditLog({
      req,
      action: "event.export.twoSheets",
      entityType: "event",
      entityId: req.params.id,
      metadata: {
        accredited: accreditedRows.length,
        fueraDeBase: fueraDeBaseRows.length,
        format: "xlsx"
      }
    });

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="acreditacion-2-hojas__${fileSuffixFromEvent(event)}.xlsx"`
    );
    res.send(buffer);
  } catch (error) {
    next(error);
  }
});

/** XLSX con la nómina volcada en MySQL ACREDITADOS (una tabla por evento). */
router.get("/:id/export/acreditados-mysql", async (req, res, next) => {
  try {
    await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
    if (!isAcreditadosMysqlConfigured()) {
      throw new AppError("MySQL ACREDITADOS no está configurado en el servidor.", 503);
    }
    const event = await prisma.event.findUnique({
      where: { id: req.params.id },
      select: {
        id: true,
        slug: true,
        name: true,
        status: true,
        closedAt: true,
        archivedToSheetsAt: true,
        googleSheetName: true,
        googleSpreadsheetId: true
      }
    });
    if (!event) {
      throw new AppError("Evento no encontrado", 404);
    }
    if (!isEligibleForAcreditadosMysqlDump(event)) {
      throw new AppError(
        "La base de ACREDITADOS solo está disponible 30 días después de cerrar el evento.",
        409
      );
    }
    let tableName: string;
    let rows: string[][];
    try {
      const synced = await syncEventToAcreditadosMysql(event);
      tableName = synced.tableName;
      rows = await fetchAcreditadosMysqlRows(tableName);
    } catch (err) {
      throw new AppError(formatMysqlError(err), 503);
    }
    const filename = `base-acreditados__${fileSuffixFromEvent(event)}.xlsx`;
    const buffer = buildAcreditadosMysqlXlsxBuffer(rows);
    await createAuditLog({
      req,
      action: "event.export.acreditadosMysql",
      entityType: "event",
      entityId: req.params.id,
      metadata: { tableName, rows: rows.length, format: "xlsx" }
    });
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(buffer);
  } catch (error) {
    next(error);
  }
});

/** XLSX de la nómina del evento (base importada). Mismas columnas que exportación de acreditados. */
router.get("/:id/export/people", async (req, res, next) => {
  try {
    await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
    const importedOnly = String(req.query.importedOnly ?? "true") === "true";

    const [event, rows] = await Promise.all([
      prisma.event.findUnique({ where: { id: req.params.id }, select: { slug: true, name: true, kind: true } }),
      prisma.eventPerson.findMany({
        where: {
          eventId: req.params.id,
          ...(importedOnly ? { source: "imported" as const } : {})
        },
        include: personExportInclude,
        orderBy: [{ person: { lastName: "asc" } }, { person: { firstName: "asc" } }]
      })
    ]);

    const dataRows = rows.map((row) => mapEventPersonToExportRow(row, event!.kind));
    const suffix = fileSuffixFromEvent(event);
    const filename = importedOnly
      ? `base-evento-importada__${suffix}.xlsx`
      : `nomina-evento-completa__${suffix}.xlsx`;
    const buffer = buildPersonExportXlsxBuffer("BASE", dataRows, event!.kind);

    await createAuditLog({
      req,
      action: "event.export.people",
      entityType: "event",
      entityId: req.params.id,
      metadata: { importedOnly, rows: rows.length, format: "xlsx" }
    });

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(buffer);
  } catch (error) {
    next(error);
  }
});

type GcbaGroupDimension = "ministerio" | "rol";
type VecinoGroupDimension = "comuna" | "mesa";
type GroupableDimension = GcbaGroupDimension | VecinoGroupDimension;
type GroupScope = "accredited" | "all";

const GCBA_GROUP_LABEL: Record<GcbaGroupDimension, string> = {
  ministerio: "Ministerio",
  rol: "ROL"
};

const VECINO_GROUP_LABEL: Record<VecinoGroupDimension, string> = {
  comuna: "Comuna",
  mesa: "Mesa"
};

const NO_DATA_GROUP = "Sin dato";

/**
 * Toma solo el primer nivel cuando el valor viene compuesto, p. ej.
 * "Jefatura de Gobierno · Secretaría de Comunicación · No corresponde" → "Jefatura de Gobierno".
 * Separadores soportados: · (middle dot), • (bullet) y | (pipe).
 */
function firstSegment(value: string): string {
  const first = value.split(/\s*[·•|]\s*/)[0] ?? value;
  return first.trim();
}

function groupKeyFor(kind: EventKind, dimension: GroupableDimension, row: EventPersonExportRow): string {
  if (kind === "vecinos") {
    if (dimension === "comuna") {
      const v = (row.person.comuna ?? "").trim();
      return v.length > 0 ? v : NO_DATA_GROUP;
    }
    if (dimension === "mesa") {
      const extra = row.extraData as Record<string, unknown> | null;
      const v = String(extra?.mesa ?? "").trim();
      return v.length > 0 ? v : NO_DATA_GROUP;
    }
  }
  const raw = dimension === "ministerio" ? row.person.company : row.person.position;
  const value = firstSegment((raw ?? "").trim());
  return value.length > 0 ? value : NO_DATA_GROUP;
}

function validDimensionsForKind(kind: EventKind): GroupableDimension[] {
  return kind === "vecinos" ? ["comuna", "mesa"] : ["ministerio", "rol"];
}

function groupLabelFor(kind: EventKind, dimension: GroupableDimension): string {
  if (kind === "vecinos") return VECINO_GROUP_LABEL[dimension as VecinoGroupDimension];
  return GCBA_GROUP_LABEL[dimension as GcbaGroupDimension];
}

/** Nombre de hoja válido para Excel (máx 31, sin caracteres reservados) y único dentro del libro. */
function safeSheetName(raw: string, used: Set<string>): string {
  let base = raw.replace(/[\\/?*[\]:]/g, " ").replace(/\s+/g, " ").trim().slice(0, 28);
  if (base.length === 0) base = "Grupo";
  let candidate = base;
  let n = 2;
  while (used.has(candidate.toLowerCase())) {
    const suffix = ` ${n}`;
    candidate = `${base.slice(0, 28 - suffix.length)}${suffix}`;
    n += 1;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

async function loadGroupableRows(eventId: string, scope: GroupScope): Promise<EventPersonExportRow[]> {
  return prisma.eventPerson.findMany({
    where: {
      eventId,
      ...(scope === "accredited" ? { status: EventPersonStatus.accredited } : {})
    },
    include: personExportInclude,
    orderBy: [{ person: { lastName: "asc" } }, { person: { firstName: "asc" } }]
  });
}

/** Conteos por dimensión (ministerio/ROL) para previsualizar el panel de descargas. */
router.get("/:id/people/breakdown", async (req, res, next) => {
  try {
    await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
    const event = await prisma.event.findUniqueOrThrow({
      where: { id: req.params.id },
      select: { kind: true }
    });
    const by = String(req.query.by ?? (event.kind === "vecinos" ? "comuna" : "ministerio")) as GroupableDimension;
    const scope = (String(req.query.scope ?? "accredited") as GroupScope);
    if (!validDimensionsForKind(event.kind).includes(by)) {
      res.status(400).json({
        message: `Parámetro by inválido (${validDimensionsForKind(event.kind).join(" | ")})`
      });
      return;
    }

    const rows = await loadGroupableRows(req.params.id, scope === "all" ? "all" : "accredited");
    const counts = new Map<string, number>();
    for (const row of rows) {
      const key = groupKeyFor(event.kind, by, row);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }

    const groups = [...counts.entries()]
      .map(([key, count]) => ({ key, count }))
      .sort((a, b) => (b.count - a.count) || a.key.localeCompare(b.key, "es"));

    res.json({ by, scope: scope === "all" ? "all" : "accredited", total: rows.length, groups, eventKind: event.kind });
  } catch (error) {
    next(error);
  }
});

/** Estado del volcado a MySQL ACREDITADOS (toggle enableGoogleSheets). */
router.get("/:id/sheets/stats", async (req, res, next) => {
  try {
    await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
    const event = await prisma.event.findUniqueOrThrow({
      where: { id: req.params.id },
      select: {
        enableGoogleSheets: true,
        googleSheetName: true,
        googleSpreadsheetId: true,
        archivedToSheetsAt: true,
        status: true,
        closedAt: true
      }
    });
    if (!event.enableGoogleSheets && !event.googleSpreadsheetId) {
      res.status(400).json({ message: "Este evento no tiene volcado a MySQL ACREDITADOS habilitado" });
      return;
    }
    res.json({
      sheetsConfigured: isAcreditadosMysqlConfigured(),
      googleSheetsEnabled: googleSheetsActive(event) && isAcreditadosMysqlConfigured(),
      ...acreditadosStatsFields(event),
      lastSheetError: getVecinoSheetError(req.params.id)
    });
  } catch (error) {
    next(error);
  }
});

/** Estado de mesas (eventos con enableMesas y mesaCount configurado). */
router.get("/:id/mesas/stats", async (req, res, next) => {
  try {
    await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
    const event = await prisma.event.findUniqueOrThrow({
      where: { id: req.params.id },
      select: {
        kind: true,
        enableMesas: true,
        enableGoogleSheets: true,
        mesaCount: true,
        googleSheetName: true,
        googleSpreadsheetId: true,
        archivedToSheetsAt: true,
        status: true,
        closedAt: true
      }
    });
    if (!event.enableMesas) {
      res.status(400).json({ message: "Este evento no tiene mesas habilitadas" });
      return;
    }
    if (!event.mesaCount || event.mesaCount < 1) {
      res.json({
        mesaCount: null,
        mesas: [],
        totalAccredited: 0,
        totalAssigned: 0,
        unassignedAccredited: 0,
        autoAssignEnabled: false,
        sheetsConfigured: isAcreditadosMysqlConfigured(),
        googleSheetsEnabled: googleSheetsActive(event) && isAcreditadosMysqlConfigured(),
        ...acreditadosStatsFields(event),
        lastSheetError: getVecinoSheetError(req.params.id)
      });
      return;
    }
    const stats = await getMesaStats(req.params.id, event.mesaCount);
    res.json({
      ...stats,
      autoAssignEnabled: true,
      sheetsConfigured: isAcreditadosMysqlConfigured(),
      googleSheetsEnabled: googleSheetsActive(event) && isAcreditadosMysqlConfigured(),
      ...acreditadosStatsFields(event),
      lastSheetError: getVecinoSheetError(req.params.id)
    });
  } catch (error) {
    next(error);
  }
});

/** Configurar cantidad de mesas al iniciar acreditación. */
router.patch(
  "/:id/mesas/config",
  requireRoles(...ACCREDIT_ROLES),
  validateBody(vecinosMesaConfigSchema),
  async (req, res, next) => {
    try {
      await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
      const event = await prisma.event.findUniqueOrThrow({
        where: { id: req.params.id },
        select: { enableMesas: true }
      });
      if (!event.enableMesas) {
        res.status(400).json({ message: "Este evento no tiene mesas habilitadas" });
        return;
      }
      const updated = await prisma.event.update({
        where: { id: req.params.id },
        data: { mesaCount: req.body.mesaCount, enableMesas: true }
      });
      await createAuditLog({
        req,
        action: "event.mesaConfig",
        entityType: "event",
        entityId: updated.id,
        metadata: { mesaCount: req.body.mesaCount }
      });
      res.json({ mesaCount: updated.mesaCount });
    } catch (error) {
      next(error);
    }
  }
);

/** XLSX con una hoja por grupo (ministerio o ROL) + hoja Resumen con los conteos. */
router.get("/:id/export/grouped", async (req, res, next) => {
  try {
    await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
    const eventMeta = await prisma.event.findUniqueOrThrow({
      where: { id: req.params.id },
      select: { slug: true, name: true, kind: true }
    });
    const by = String(req.query.by ?? (eventMeta.kind === "vecinos" ? "comuna" : "ministerio")) as GroupableDimension;
    const scope = (String(req.query.scope ?? "accredited") as GroupScope);
    if (!validDimensionsForKind(eventMeta.kind).includes(by)) {
      res.status(400).json({
        message: `Parámetro by inválido (${validDimensionsForKind(eventMeta.kind).join(" | ")})`
      });
      return;
    }
    const normalizedScope: GroupScope = scope === "all" ? "all" : "accredited";

    const rows = await loadGroupableRows(req.params.id, normalizedScope);

    const groups = new Map<string, EventPersonExportRow[]>();
    for (const row of rows) {
      const key = groupKeyFor(eventMeta.kind, by, row);
      const bucket = groups.get(key);
      if (bucket) bucket.push(row);
      else groups.set(key, [row]);
    }

    const sortedGroups = [...groups.entries()].sort(
      (a, b) => (b[1].length - a[1].length) || a[0].localeCompare(b[0], "es")
    );

    const workbook = XLSX.utils.book_new();
    const usedSheetNames = new Set<string>();

    const summaryAoa: (string | number)[][] = [
      [groupLabelFor(eventMeta.kind, by), "Cantidad"],
      ...sortedGroups.map(([name, gr]) => [name, gr.length] as (string | number)[]),
      ["TOTAL", rows.length]
    ];
    XLSX.utils.book_append_sheet(
      workbook,
      XLSX.utils.aoa_to_sheet(summaryAoa),
      safeSheetName("Resumen", usedSheetNames)
    );

    for (const [name, gr] of sortedGroups) {
      const header: string[] = [...PERSON_EXPORT_HEADER];
      header[0] = documentColumnLabel(eventMeta.kind);
      const aoa = [header, ...gr.map((row) => mapEventPersonToExportRow(row, eventMeta.kind))];
      XLSX.utils.book_append_sheet(
        workbook,
        XLSX.utils.aoa_to_sheet(aoa),
        safeSheetName(name, usedSheetNames)
      );
    }

    const buffer = XLSX.write(workbook, { type: "buffer", bookType: "xlsx" }) as Buffer;

    const suffix = fileSuffixFromEvent(eventMeta);
    const scopeLabel = normalizedScope === "all" ? "personas" : "acreditados";
    const filename = `${scopeLabel}-por-${by}__${suffix}.xlsx`;

    await createAuditLog({
      req,
      action: "event.export.grouped",
      entityType: "event",
      entityId: req.params.id,
      metadata: { by, scope: normalizedScope, groups: sortedGroups.length, rows: rows.length, format: "xlsx" }
    });

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(buffer);
  } catch (error) {
    next(error);
  }
});

/** Informe post-evento: métricas + análisis IA guardado (si existe). */
router.get("/:id/report", async (req, res, next) => {
  try {
    await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
    const payload = await buildEventReportPayload(req.params.id);
    if (!payload) {
      res.status(404).json({ message: "Evento no encontrado" });
      return;
    }
    const cache = await prisma.eventReportAiCache.findUnique({
      where: { eventId: req.params.id }
    });
    const aiAnalysis = cache?.analysis ? (cache.analysis as unknown as EventReportAiAnalysis) : null;
    res.json({
      ...payload,
      aiAnalysis: aiAnalysis && isValidAiAnalysisShape(aiAnalysis) ? aiAnalysis : null,
      aiAnalysisUpdatedAt: cache?.updatedAt.toISOString() ?? null
    });
  } catch (error) {
    next(error);
  }
});

function isValidAiAnalysisShape(x: EventReportAiAnalysis): boolean {
  return (
    typeof x === "object" &&
    x !== null &&
    typeof x.executiveSummary === "string" &&
    Array.isArray(x.keyFindings)
  );
}

/** Genera o devuelve análisis cacheado. Body: `{ regenerate?: true }` fuerza nueva llamada a Gemini. */
router.post("/:id/report/ai", async (req, res, next) => {
  try {
    await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
    const eventId = req.params.id;
    const regenerate = Boolean(req.body?.regenerate);

    const payload = await buildEventReportPayload(eventId);
    if (!payload) {
      res.status(404).json({ message: "Evento no encontrado" });
      return;
    }

    if (!regenerate) {
      const cached = await prisma.eventReportAiCache.findUnique({ where: { eventId } });
      if (cached?.analysis && isValidAiAnalysisShape(cached.analysis as EventReportAiAnalysis)) {
        res.json({
          ok: true as const,
          analysis: cached.analysis as unknown as EventReportAiAnalysis,
          fromCache: true as const
        });
        return;
      }
    }

    try {
      const analysis = await runGeminiEventAnalysis(payload);
      await prisma.eventReportAiCache.upsert({
        where: { eventId },
        create: { eventId, analysis: analysis as unknown as Prisma.InputJsonValue },
        update: { analysis: analysis as unknown as Prisma.InputJsonValue }
      });
      res.json({ ok: true as const, analysis, fromCache: false as const });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Error desconocido";
      res.status(200).json({
        ok: false as const,
        error: message,
        analysis: null,
        fromCache: false as const
      });
    }
  } catch (error) {
    next(error);
  }
});

router.get("/:id", async (req, res, next) => {
  try {
    await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
    const event = await prisma.event.findUniqueOrThrow({
      where: { id: req.params.id },
      include: {
        _count: {
          select: { eventPeople: true }
        },
        eventPeople: {
          where: { status: EventPersonStatus.accredited },
          select: { id: true }
        },
        eventUsers: {
          include: {
            user: {
              select: {
                id: true,
                name: true,
                email: true,
                role: true,
                isActive: true
              }
            }
          }
        }
      }
    });
    res.json({
      ...event,
      totalPeople: event._count.eventPeople,
      accreditedPeople: event.eventPeople.length,
      ...googleSheetsResponseFields(event)
    });
  } catch (error) {
    next(error);
  }
});

router.patch("/:id", requireRoles(...MANAGE_EVENT_ROLES), validateBody(eventPatchSchema), async (req, res, next) => {
  try {
    await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
    if (req.auth!.role === UserRole.ADMIN_VECINOS && req.body.kind && req.body.kind !== "vecinos") {
      throw new AppError("No podés cambiar el tipo de evento a GCBA", 403);
    }
    const data: Prisma.EventUpdateInput = { ...req.body };
    if (!Object.prototype.hasOwnProperty.call(req.body, "kind")) {
      delete data.kind;
    }
    if (
      Object.prototype.hasOwnProperty.call(req.body, "enableMesas") ||
      Object.prototype.hasOwnProperty.call(req.body, "enableNotes") ||
      Object.prototype.hasOwnProperty.call(req.body, "enableReferentes") ||
      Object.prototype.hasOwnProperty.call(req.body, "mesaCount")
    ) {
      const current = await prisma.event.findUniqueOrThrow({
        where: { id: req.params.id },
        select: { enableMesas: true, enableNotes: true, enableReferentes: true, mesaCount: true }
      });
      const features = normalizeEventFeatures({
        enableMesas: req.body.enableMesas ?? current.enableMesas,
        enableNotes: req.body.enableNotes ?? current.enableNotes,
        enableReferentes: req.body.enableReferentes ?? current.enableReferentes,
        mesaCount: req.body.mesaCount ?? current.mesaCount
      });
      data.enableMesas = features.enableMesas;
      data.enableNotes = features.enableNotes;
      data.enableReferentes = features.enableReferentes;
      data.mesaCount = features.mesaCount;
    }
    if (Object.prototype.hasOwnProperty.call(req.body, "enableGoogleSheets")) {
      data.enableGoogleSheets = Boolean(req.body.enableGoogleSheets);
    }
    const currentForSheets = await prisma.event.findUniqueOrThrow({
      where: { id: req.params.id },
      select: {
        id: true,
        name: true,
        slug: true,
        status: true,
        enableGoogleSheets: true,
        googleSheetName: true,
        googleSpreadsheetId: true,
        archivedToSheetsAt: true
      }
    });
    const closesNow = shouldSyncToBaseOnStatusChange(
      currentForSheets.status,
      String(req.body.status ?? currentForSheets.status)
    );
    if (Object.prototype.hasOwnProperty.call(req.body, "status")) {
      const nextStatus = req.body.status as EventStatus;
      const offloaded =
        Boolean(currentForSheets.archivedToSheetsAt) || currentForSheets.status === EventStatus.archived;
      if (offloaded && nextStatus !== EventStatus.archived) {
        throw new AppError("Este evento ya está archivado y no se puede reabrir.", 409);
      }
      if (nextStatus === EventStatus.closed && currentForSheets.status !== EventStatus.closed) {
        data.closedAt = new Date();
      } else if (nextStatus === EventStatus.active || nextStatus === EventStatus.draft) {
        data.closedAt = null;
      }
    }
    if (typeof req.body.name === "string") {
      data.slug = slugFromEventName(req.body.name);
    }
    const event = await prisma.event.update({
      where: { id: req.params.id },
      data
    });
    await createAuditLog({
      req,
      action: "event.update",
      entityType: "event",
      entityId: event.id,
      metadata: req.body
    });
    if (closesNow) {
      void syncClosedEventToBase(event.id).catch((err) => {
        logger.error({ err, eventId: event.id }, "El evento cerró pero no pudo sincronizarse a BASE_ACREDITADOS");
      });
    }
    res.json({
      ...event,
      ...googleSheetsResponseFields(event)
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      next(new AppError("Ya existe un evento con ese nombre o identificador", 409));
      return;
    }
    next(error);
  }
});

router.post("/:id/archive-to-sheets", requireRoles("SUPERADMIN"), async (req, res, next) => {
  try {
    await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
    const result = await archiveEventToSheets(req.params.id);
    const event = await prisma.event.findUniqueOrThrow({ where: { id: req.params.id } });
    try {
      await createAuditLog({
        req,
        action: "event.archiveToSheets",
        entityType: "event",
        entityId: req.params.id,
        metadata: { spreadsheetId: result.spreadsheetId }
      });
    } catch (auditErr) {
      logger.warn({ err: auditErr, eventId: req.params.id }, "Audit log de archivo a Sheets falló");
    }
    res.json({
      ...event,
      totalPeople: 0,
      accreditedPeople: 0,
      ...googleSheetsResponseFields(event),
      googleSheetUrl: result.googleSheetUrl,
      googleSheetName: result.tableName
    });
  } catch (error) {
    logger.error({ err: error, eventId: req.params.id }, "POST /events/:id/archive-to-sheets");
    if (isArchiveEventToSheetsError(error)) {
      const status = error.code === "NOT_FOUND" ? 404 : error.code === "ALREADY_ARCHIVED" ? 409 : 503;
      next(new AppError(error.message, status));
      return;
    }
    const raw = error instanceof Error ? error.message : String(error);
    next(new AppError(raw.slice(0, 500) || "No se pudo exportar a MySQL ACREDITADOS.", 503));
  }
});

router.delete("/:id", requireRoles(...MANAGE_EVENT_ROLES), async (req, res, next) => {
  try {
    await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
    const event = await prisma.event.findUnique({
      where: { id: req.params.id },
      select: { id: true, name: true }
    });
    if (!event) {
      res.status(404).json({ message: "Evento no encontrado" });
      return;
    }
    await prisma.event.delete({ where: { id: req.params.id } });
    await createAuditLog({
      req,
      action: "event.delete",
      entityType: "event",
      entityId: event.id,
      metadata: { name: event.name }
    });
    res.status(204).send();
  } catch (error) {
    next(error);
  }
});

router.post("/:id/users", requireRoles("SUPERADMIN", "ADMIN_VECINOS"), validateBody(assignUsersSchema), async (req, res, next) => {
  try {
    await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
    await assertEventKindForRole(req.params.id, req.auth!.role);
    await prisma.eventUser.deleteMany({ where: { eventId: req.params.id } });
    await prisma.eventUser.createMany({
      data: req.body.userIds.map((userId: string) => ({
        eventId: req.params.id,
        userId
      }))
    });
    await createAuditLog({
      req,
      action: "event.assignUsers",
      entityType: "event",
      entityId: req.params.id,
      metadata: { userIds: req.body.userIds }
    });
    res.status(204).send();
  } catch (error) {
    next(error);
  }
});

/** Crea un usuario operativo y lo agrega al acceso del evento en una sola transacción. */
router.post(
  "/:id/users/create-and-assign",
  requireRoles("SUPERADMIN", "ADMIN_VECINOS"),
  validateBody(createEventStaffUserSchema),
  async (req, res, next) => {
    const eventId = req.params.id;
    try {
      await ensureAccess(eventId, req.auth!.id, req.auth!.role);
      await assertEventKindForRole(eventId, req.auth!.role);
      if (
        req.auth!.role === UserRole.ADMIN_VECINOS &&
        !VECINOS_CREATABLE_ROLES.includes(req.body.role)
      ) {
        throw new AppError("Rol no permitido para administrador de vecinos", 403);
      }

      const email = req.body.email.trim().toLowerCase();
      const { user, assignedUserIds } = await prisma.$transaction(async (tx) => {
        const passwordHash = await bcrypt.hash(req.body.password, 12);
        const created = await tx.user.create({
          data: {
            name: req.body.name.trim(),
            email,
            role: req.body.role,
            isActive: true,
            passwordHash
          },
          select: {
            id: true,
            name: true,
            email: true,
            role: true,
            isActive: true,
            createdAt: true
          }
        });

        const existing = await tx.eventUser.findMany({
          where: { eventId },
          select: { userId: true }
        });
        const userIds = [...new Set([...existing.map((e) => e.userId), created.id])];

        await tx.eventUser.deleteMany({ where: { eventId } });
        await tx.eventUser.createMany({
          data: userIds.map((userId) => ({ eventId, userId }))
        });

        return { user: created, assignedUserIds: userIds };
      });

      await createAuditLog({
        req,
        action: "user.create",
        entityType: "user",
        entityId: user.id,
        metadata: { role: user.role, eventId, withEventAccess: true }
      });
      await createAuditLog({
        req,
        action: "event.assignUsers",
        entityType: "event",
        entityId: eventId,
        metadata: { userIds: assignedUserIds }
      });

      res.status(201).json(user);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        next(new AppError("Ya existe un usuario con ese email", 409));
        return;
      }
      next(error);
    }
  }
);

const accreditBulkBodySchema = z.object({
  eventPersonIds: z.array(z.string()).min(1).max(500),
  notes: z.string().optional().nullable(),
  mesa: z.coerce.number().int().min(1).max(99).optional()
});

type EventForAccredit = {
  id: string;
  kind: EventKind;
  name: string;
  slug: string;
  startAt: Date;
  enableMesas: boolean;
  enableGoogleSheets: boolean;
  mesaCount: number | null;
  googleSheetName: string | null;
  googleSpreadsheetId: string | null;
};

async function accreditEventPersonRecord(params: {
  eventPersonId: string;
  eventId: string;
  userId: string;
  event: EventForAccredit;
  mesa?: number;
  notes?: string | null;
  skipIfAccredited?: boolean;
}) {
  const current = await prisma.eventPerson.findUniqueOrThrow({
    where: { id: params.eventPersonId }
  });
  if (current.eventId !== params.eventId) throw new AppError("Registro fuera de evento", 400);
  if (current.status === EventPersonStatus.accredited) {
    if (params.skipIfAccredited) return null;
    ensureNotAlreadyAccredited(current.status);
  }

  let extraData = (current.extraData as Record<string, unknown> | null) ?? {};
  let assignedMesa: number | null = null;

  if (mesasActive(params.event)) {
    const mesaNum =
      typeof params.mesa === "number" ? params.mesa : parseMesaNumber(params.mesa);
    if (!mesaNum || mesaNum < 1 || mesaNum > (params.event.mesaCount ?? 0)) {
      throw new AppError(`Seleccioná una mesa entre 1 y ${params.event.mesaCount}`, 400);
    }
    assignedMesa = mesaNum;
    extraData = mergeMesaIntoExtraData(extraData, mesaNum);
  }

  const eventPerson = await prisma.eventPerson.update({
    where: { id: params.eventPersonId },
    data: {
      status: "accredited",
      accreditedAt: new Date(),
      accreditedByUserId: params.userId,
      accreditationNotes: params.notes ?? null,
      extraData: Object.keys(extraData).length > 0 ? (extraData as Prisma.InputJsonValue) : Prisma.JsonNull
    },
    include: { person: true, accreditedByUser: { select: { id: true, name: true } } }
  });

  return { eventPerson, assignedMesa };
}

router.get("/:id/referentes", async (req, res, next) => {
  try {
    await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
    const q = String(req.query.q ?? "").trim();
    const qDigits = q.replace(/\D/g, "");
    const rows = await prisma.eventReferente.findMany({
      where: {
        eventId: req.params.id,
        ...(q.length >= 2
          ? {
              OR: [
                { name: { contains: q, mode: Prisma.QueryMode.insensitive } },
                { email: { contains: q, mode: Prisma.QueryMode.insensitive } },
                { emailNormalized: { contains: q.toLowerCase() } },
                ...(qDigits.length >= 6
                  ? [
                      { phone: { contains: qDigits } },
                      { emailNormalized: { contains: `dni:${qDigits}` } },
                      { eventPerson: { person: { dni: { contains: qDigits } } } },
                      { eventPerson: { person: { cuilNormalized: { contains: qDigits } } } }
                    ]
                  : [])
              ]
            }
          : {})
      },
      include: {
        eventPerson: { select: { id: true, status: true } },
        _count: { select: { people: true } },
        people: { select: { status: true } }
      },
      orderBy: { name: "asc" },
      take: q.length >= 2 ? 50 : 2000
    });
    res.json({
      total: rows.length,
      rows: rows.map((row) => ({
        id: row.id,
        name: row.name,
        email: row.email,
        phone: row.phone,
        peopleCount: row._count.people,
        pendingCount: row.people.filter((p) => p.status === EventPersonStatus.pending).length,
        accreditedCount: row.people.filter((p) => p.status === EventPersonStatus.accredited).length,
        eventPersonId: row.eventPerson?.id ?? row.eventPersonId,
        eventPersonStatus: row.eventPerson?.status ?? null
      }))
    });
  } catch (error) {
    next(error);
  }
});

router.get("/:id/referentes/:referenteId", async (req, res, next) => {
  try {
    await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
    const referente = await prisma.eventReferente.findFirst({
      where: { id: req.params.referenteId, eventId: req.params.id },
      include: {
        eventPerson: {
          include: { person: true, accreditedByUser: { select: { id: true, name: true } } }
        },
        people: {
          where: { isReferente: false },
          include: { person: true, accreditedByUser: { select: { id: true, name: true } } },
          orderBy: [{ person: { lastName: "asc" } }, { person: { firstName: "asc" } }]
        }
      }
    });
    if (!referente) throw new AppError("Grupo no encontrado", 404);
    res.json({
      id: referente.id,
      name: referente.name,
      email: referente.email,
      phone: referente.phone,
      eventPerson: referente.eventPerson,
      people: referente.people
    });
  } catch (error) {
    next(error);
  }
});

router.get("/:id/people", async (req, res, next) => {
  try {
    await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
    const page = Number(req.query.page ?? 1);
    const pageSize = Number(req.query.pageSize ?? 20);
    const q = String(req.query.q ?? "").trim();
    const status = req.query.status as EventPersonStatus | undefined;
    const source = req.query.source as "imported" | "manual" | undefined;
    const accreditedByUserId = req.query.accreditedByUserId as string | undefined;

    const qDigits = q ? normalizeCuil(q) : "";
    const orFilters: Prisma.EventPersonWhereInput[] = [];
    if (q) {
      if (qDigits.length > 0) {
        orFilters.push({ person: { cuilNormalized: { contains: qDigits } } });
      }
      orFilters.push(
        { person: { firstName: { contains: q, mode: Prisma.QueryMode.insensitive } } },
        { person: { lastName: { contains: q, mode: Prisma.QueryMode.insensitive } } },
        { person: { dni: { contains: q, mode: Prisma.QueryMode.insensitive } } },
        { person: { email: { contains: q, mode: Prisma.QueryMode.insensitive } } }
      );
    }

    const where = {
      eventId: req.params.id,
      ...(status ? { status } : {}),
      ...(source ? { source } : {}),
      ...(accreditedByUserId ? { accreditedByUserId } : {}),
      ...(req.query.excludeReferentes === "true" ? { isReferente: false } : {}),
      ...(orFilters.length > 0 ? { OR: orFilters } : {})
    };

    const [total, rows] = await Promise.all([
      prisma.eventPerson.count({ where }),
      prisma.eventPerson.findMany({
        where,
        include: {
          person: true,
          accreditedByUser: { select: { id: true, name: true } }
        },
        orderBy: { updatedAt: "desc" },
        skip: (page - 1) * pageSize,
        take: pageSize
      })
    ]);

    res.json({ total, page, pageSize, rows });
  } catch (error) {
    next(error);
  }
});

const bulkDeletePeopleScopes = ["all", "accredited", "pending", "imported", "accredited_imported"] as const;
type BulkDeletePeopleScope = (typeof bulkDeletePeopleScopes)[number];

const bulkUnaccreditScopes = ["accredited", "accredited_imported"] as const;
type BulkUnaccreditScope = (typeof bulkUnaccreditScopes)[number];

function isBulkUnaccreditScope(scope: BulkDeletePeopleScope): scope is BulkUnaccreditScope {
  return (bulkUnaccreditScopes as readonly string[]).includes(scope);
}

function buildUnaccreditData(extraData: Record<string, unknown> | null | undefined) {
  const cleaned = extraDataWithoutMesa(extraData);
  return {
    status: EventPersonStatus.pending,
    accreditedAt: null,
    accreditedByUserId: null,
    accreditationNotes: null,
    eventNotes: null,
    extraData:
      cleaned && Object.keys(cleaned).length > 0 ? (cleaned as Prisma.InputJsonValue) : Prisma.JsonNull
  };
}

/** Elimina personas del evento en lote, o revierte acreditaciones según scope. */
router.delete(
  "/:id/people/bulk",
  requireRoles(...MANAGE_EVENT_ROLES),
  async (req, res, next) => {
    try {
      await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
      const scope = String(req.query.scope ?? "") as BulkDeletePeopleScope;
      if (!bulkDeletePeopleScopes.includes(scope)) {
        res.status(400).json({
          message: "Parámetro scope requerido: all, accredited, pending, imported o accredited_imported"
        });
        return;
      }

      const where: Prisma.EventPersonWhereInput = { eventId: req.params.id };
      if (scope === "accredited") where.status = EventPersonStatus.accredited;
      else if (scope === "pending") where.status = EventPersonStatus.pending;
      else if (scope === "imported") where.source = "imported";
      else if (scope === "accredited_imported") {
        where.status = EventPersonStatus.accredited;
        where.source = "imported";
      }

      if (isBulkUnaccreditScope(scope)) {
        const rows = await prisma.eventPerson.findMany({
          where,
          select: { id: true, extraData: true }
        });
        if (rows.length > 0) {
          await prisma.$transaction(
            rows.map((row) =>
              prisma.eventPerson.update({
                where: { id: row.id },
                data: buildUnaccreditData(row.extraData as Record<string, unknown> | null)
              })
            )
          );
        }
        await createAuditLog({
          req,
          action: "eventPerson.bulkUnaccredit",
          entityType: "event",
          entityId: req.params.id,
          metadata: { scope, unaccredited: rows.length }
        });
        res.json({ unaccredited: rows.length, scope });
        return;
      }

      const eventId = req.params.id;
      const { deleted, deletedReferentes } = await prisma.$transaction(async (tx) => {
        // EventReferente no se borra en cascada al vaciar personas (onDelete: SetNull),
        // así que hay que limpiarlo a mano; si no, Grupos queda con huérfanos.
        let referenteIds: string[];
        if (scope === "all") {
          referenteIds = (
            await tx.eventReferente.findMany({ where: { eventId }, select: { id: true } })
          ).map((r) => r.id);
        } else {
          const peopleToDelete = await tx.eventPerson.findMany({
            where,
            select: { id: true }
          });
          const personIds = peopleToDelete.map((p) => p.id);
          referenteIds =
            personIds.length === 0
              ? []
              : (
                  await tx.eventReferente.findMany({
                    where: { eventId, eventPersonId: { in: personIds } },
                    select: { id: true }
                  })
                ).map((r) => r.id);
        }

        if (referenteIds.length > 0) {
          await tx.eventPerson.updateMany({
            where: { eventId, referenteId: { in: referenteIds } },
            data: { referenteId: null }
          });
          await tx.eventReferente.updateMany({
            where: { id: { in: referenteIds } },
            data: { eventPersonId: null }
          });
          await tx.eventReferente.deleteMany({ where: { id: { in: referenteIds } } });
        }

        const deletedPeople = await tx.eventPerson.deleteMany({ where });
        return { deleted: deletedPeople.count, deletedReferentes: referenteIds.length };
      });

      await createAuditLog({
        req,
        action: "eventPerson.bulkDelete",
        entityType: "event",
        entityId: eventId,
        metadata: { scope, deleted, deletedReferentes }
      });
      res.json({ deleted, deletedReferentes, scope });
    } catch (error) {
      next(error);
    }
  }
);

router.delete(
  "/:id/people/:eventPersonId",
  requireRoles(...MANAGE_EVENT_ROLES),
  async (req, res, next) => {
    try {
      await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
      const eventPerson = await prisma.eventPerson.findUnique({
        where: { id: req.params.eventPersonId },
        include: {
          person: { select: { firstName: true, lastName: true, cuilNormalized: true } },
          asReferente: { select: { id: true } }
        }
      });
      if (!eventPerson || eventPerson.eventId !== req.params.id) {
        res.status(404).json({ message: "Persona no encontrada en este evento" });
        return;
      }

      await prisma.$transaction(async (tx) => {
        if (eventPerson.asReferente?.id) {
          const referenteId = eventPerson.asReferente.id;
          await tx.eventPerson.updateMany({
            where: { referenteId },
            data: { referenteId: null }
          });
          await tx.eventReferente.update({
            where: { id: referenteId },
            data: { eventPersonId: null }
          });
          await tx.eventReferente.delete({ where: { id: referenteId } });
        }
        await tx.eventPerson.delete({ where: { id: eventPerson.id } });
      });
      await createAuditLog({
        req,
        action: "eventPerson.delete",
        entityType: "eventPerson",
        entityId: eventPerson.id,
        metadata: {
          eventId: req.params.id,
          cuil: eventPerson.person.cuilNormalized,
          status: eventPerson.status
        }
      });
      res.status(204).send();
    } catch (error) {
      next(error);
    }
  }
);

router.get("/:id/people/search", async (req, res, next) => {
  try {
    await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
    const event = await prisma.event.findUniqueOrThrow({
      where: { id: req.params.id },
      select: { kind: true }
    });
    const raw = String(req.query.cuil ?? req.query.dni ?? "").trim();
    const digits = normalizeCuil(raw);

    if (event.kind === "vecinos") {
      const dni = normalizeDni(raw);
      if (!dni) {
        throw new AppError("Ingresá un DNI válido (6 a 8 dígitos)", 400);
      }
      const cuilSynthetic = syntheticCuilFromDni(dni);
      const personWhere: Prisma.PersonWhereInput = {
        OR: [{ dni }, { cuilNormalized: cuilSynthetic }]
      };

      const eventPerson = await prisma.eventPerson.findFirst({
        where: { eventId: req.params.id, person: personWhere },
        include: { person: true, accreditedByUser: { select: { id: true, name: true } } }
      });
      if (eventPerson) {
        res.json({ inEvent: true, eventPerson });
        return;
      }

      const vecinoDirectoryPerson = await prisma.vecinoDirectoryPerson.findUnique({ where: { dni } });
      if (vecinoDirectoryPerson) {
        res.json({
          inEvent: false,
          fromDirectory: true,
          directoryKind: "vecinos",
          directoryPerson: toVecinoDirectoryPersonDto(vecinoDirectoryPerson)
        });
        return;
      }

      res.status(404).json({ message: "No encontrado en este evento ni en el directorio de vecinos" });
      return;
    }

    let personWhere: Prisma.PersonWhereInput;
    if (digits.length === 11) {
      if (!isValidCuil(digits)) throw new AppError("CUIL inválido", 400);
      const dni = dniFromCuil(digits);
      personWhere = dni
        ? { OR: [{ cuilNormalized: digits }, { dni }] }
        : { cuilNormalized: digits };
    } else if (digits.length >= 6 && digits.length <= 8) {
      personWhere = { dni: digits };
    } else {
      throw new AppError("Ingresá un CUIL válido (11 dígitos) o un DNI (6 a 8 dígitos)", 400);
    }

    const eventPerson = await prisma.eventPerson.findFirst({
      where: {
        eventId: req.params.id,
        person: personWhere
      },
      include: { person: true, accreditedByUser: { select: { id: true, name: true } } }
    });

    if (eventPerson) {
      res.json({ inEvent: true, eventPerson });
      return;
    }

    const directoryDni = digits.length === 11 ? dniFromCuil(digits) : digits;
    const directoryWhere: Prisma.DirectoryPersonWhereInput =
      digits.length === 11
        ? directoryDni
          ? { OR: [{ cuilNormalized: digits }, { dni: directoryDni }] }
          : { cuilNormalized: digits }
        : { dni: digits };

    const directoryPerson = await prisma.directoryPerson.findFirst({
      where: directoryWhere
    });

    if (directoryPerson) {
      res.json({
        inEvent: false,
        fromDirectory: true,
        directoryKind: "gcba",
        directoryPerson: toDirectoryPersonDto(directoryPerson)
      });
      return;
    }

    res.status(404).json({ message: "No encontrado en este evento ni en el directorio GCBA" });
  } catch (error) {
    next(error);
  }
});

/**
 * Búsqueda por nombre/apellido en el directorio (GCBA o vecinos), excluyendo a quienes
 * ya están cargados en la base del evento. Sirve para acreditar fuera de base sin DNI.
 */
router.get("/:id/directory/search", async (req, res, next) => {
  try {
    await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
    const event = await prisma.event.findUniqueOrThrow({
      where: { id: req.params.id },
      select: { kind: true }
    });
    const q = String(req.query.q ?? "").trim();
    const tokens = q
      .split(/[\s,]+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 2 && !/^\d+$/.test(t))
      .slice(0, 4);
    if (tokens.length === 0 || q.length < 3) {
      res.json({ directoryKind: event.kind === "vecinos" ? "vecinos" : "gcba", rows: [] });
      return;
    }
    const nameFilters = tokens.map((t) => ({
      OR: [
        { lastName: { contains: t, mode: Prisma.QueryMode.insensitive } },
        { firstName: { contains: t, mode: Prisma.QueryMode.insensitive } }
      ]
    }));
    const LIMIT = 20;

    if (event.kind === "vecinos") {
      const candidates = await prisma.vecinoDirectoryPerson.findMany({
        where: { AND: nameFilters },
        orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
        take: LIMIT * 2
      });
      const dnis = candidates.map((c) => c.dni);
      const inEvent = dnis.length
        ? await prisma.eventPerson.findMany({
            where: {
              eventId: req.params.id,
              person: { OR: [{ dni: { in: dnis } }, { cuilNormalized: { in: dnis.map(syntheticCuilFromDni) } }] }
            },
            select: { person: { select: { dni: true } } }
          })
        : [];
      const taken = new Set(inEvent.map((e) => e.person.dni).filter(Boolean) as string[]);
      res.json({
        directoryKind: "vecinos",
        rows: candidates
          .filter((c) => !taken.has(c.dni))
          .slice(0, LIMIT)
          .map(toVecinoDirectoryPersonDto)
      });
      return;
    }

    const candidates = await prisma.directoryPerson.findMany({
      where: { AND: nameFilters },
      orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
      take: LIMIT * 2
    });
    const cuils = candidates.map((c) => c.cuilNormalized);
    const dnis = candidates.map((c) => c.dni).filter((d): d is string => Boolean(d));
    const inEvent = cuils.length
      ? await prisma.eventPerson.findMany({
          where: {
            eventId: req.params.id,
            person: { OR: [{ cuilNormalized: { in: cuils } }, ...(dnis.length ? [{ dni: { in: dnis } }] : [])] }
          },
          select: { person: { select: { cuilNormalized: true, dni: true } } }
        })
      : [];
    const takenCuils = new Set(inEvent.map((e) => e.person.cuilNormalized));
    const takenDnis = new Set(inEvent.map((e) => e.person.dni).filter(Boolean) as string[]);
    res.json({
      directoryKind: "gcba",
      rows: candidates
        .filter((c) => !takenCuils.has(c.cuilNormalized) && !(c.dni && takenDnis.has(c.dni)))
        .slice(0, LIMIT)
        .map(toDirectoryPersonDto)
    });
  } catch (error) {
    next(error);
  }
});

router.post(
  "/:id/people/manual-from-directory",
  requireRoles(...ACCREDIT_ROLES),
  validateBody(manualFromDirectorySchema),
  async (req, res, next) => {
    try {
      await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
      await assertEventAcceptingAccreditations(req.params.id);
      const event = await prisma.event.findUniqueOrThrow({
        where: { id: req.params.id },
        select: { kind: true }
      });

      if (event.kind === "vecinos") {
        const dni =
          normalizeDni(String(req.body.dni ?? "")) ??
          (req.body.cuilNormalized ? normalizeDni(dniFromCuil(req.body.cuilNormalized) ?? "") : null);
        if (!dni) throw new AppError("DNI inválido", 400);

        const directoryPerson = await prisma.vecinoDirectoryPerson.findUnique({ where: { dni } });
        if (!directoryPerson) throw new AppError("No está en el directorio de vecinos", 404);

        const cuilNormalized = syntheticCuilFromDni(dni);
        const existing = await prisma.person.findFirst({
          where: { OR: [{ dni }, { cuilNormalized }] }
        });

        const person = existing
          ? await prisma.person.update({
              where: { id: existing.id },
              data: {
                cuilNormalized,
                cuilRaw: dni,
                dni,
                firstName: directoryPerson.firstName,
                lastName: directoryPerson.lastName,
                email: directoryPerson.email ?? existing.email,
                phone: directoryPerson.phone ?? existing.phone,
                address: directoryPerson.address ?? existing.address,
                comuna: directoryPerson.comuna ?? existing.comuna
              }
            })
          : await prisma.person.create({
              data: {
                cuilNormalized,
                cuilRaw: dni,
                dni,
                firstName: directoryPerson.firstName,
                lastName: directoryPerson.lastName,
                email: directoryPerson.email,
                phone: directoryPerson.phone,
                address: directoryPerson.address,
                comuna: directoryPerson.comuna
              }
            });

        const eventPerson = await prisma.eventPerson.upsert({
          where: { eventId_personId: { eventId: req.params.id, personId: person.id } },
          update: {},
          create: {
            eventId: req.params.id,
            personId: person.id,
            source: "manual"
          },
          include: { person: true, accreditedByUser: { select: { id: true, name: true } } }
        });

        await createAuditLog({
          req,
          action: "eventPerson.manualFromDirectory",
          entityType: "eventPerson",
          entityId: eventPerson.id,
          metadata: { dni, kind: "vecinos" }
        });

        res.status(201).json(eventPerson);
        return;
      }

      const cuilNormalized = normalizeCuil(String(req.body.cuilNormalized ?? ""));
      if (!isValidCuil(cuilNormalized)) throw new AppError("CUIL inválido", 400);

      const directoryPerson = await prisma.directoryPerson.findUnique({
        where: { cuilNormalized }
      });
      if (!directoryPerson) {
        throw new AppError("No está en el directorio GCBA", 404);
      }

      const email = pickDirectoryEmail(directoryPerson);
      const existing = await prisma.person.findFirst({
        where: {
          OR: [
            { cuilNormalized },
            ...(directoryPerson.dni ? [{ dni: directoryPerson.dni }] : [])
          ]
        }
      });

      const person = existing
        ? await prisma.person.update({
            where: { id: existing.id },
            data: {
              cuilNormalized,
              cuilRaw: cuilNormalized,
              firstName: directoryPerson.firstName,
              lastName: directoryPerson.lastName,
              dni: directoryPerson.dni ?? existing.dni,
              email: email ?? existing.email,
              company: directoryPerson.ministerio ?? existing.company,
              position: directoryPerson.litPuesto ?? existing.position
            }
          })
        : await prisma.person.create({
            data: {
              cuilNormalized,
              cuilRaw: cuilNormalized,
              firstName: directoryPerson.firstName,
              lastName: directoryPerson.lastName,
              dni: directoryPerson.dni,
              email,
              company: directoryPerson.ministerio,
              position: directoryPerson.litPuesto
            }
          });

      const eventPerson = await prisma.eventPerson.upsert({
        where: {
          eventId_personId: {
            eventId: req.params.id,
            personId: person.id
          }
        },
        update: {},
        create: {
          eventId: req.params.id,
          personId: person.id,
          source: "manual"
        },
        include: { person: true, accreditedByUser: { select: { id: true, name: true } } }
      });

      await createAuditLog({
        req,
        action: "eventPerson.manualFromDirectory",
        entityType: "eventPerson",
        entityId: eventPerson.id,
        metadata: { cuilNormalized }
      });

      res.status(201).json(eventPerson);
    } catch (error) {
      next(error);
    }
  }
);

router.post("/:id/people/manual", requireRoles(...ACCREDIT_ROLES), validateBody(manualPersonSchema), async (req, res, next) => {
  try {
    await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
    await assertEventAcceptingAccreditations(req.params.id);
    const doc = parseManualDocument(req.body.cuilRaw);
    const existing = await prisma.person.findFirst({
      where: {
        OR: [
          { cuilNormalized: doc.cuilNormalized },
          ...(doc.dni ? [{ dni: doc.dni }] : [])
        ]
      }
    });

    const personData = {
      cuilRaw: doc.cuilRaw,
      firstName: req.body.firstName,
      lastName: req.body.lastName,
      email: req.body.email,
      phone: req.body.phone,
      notes: req.body.notes,
      dni: doc.dni ?? existing?.dni ?? null
    };

    const person = existing
      ? await prisma.person.update({
          where: { id: existing.id },
          data: {
            ...personData,
            cuilNormalized: existing.cuilNormalized.length === 11 && isValidCuil(existing.cuilNormalized)
              ? existing.cuilNormalized
              : doc.cuilNormalized
          }
        })
      : await prisma.person.create({
          data: {
            cuilNormalized: doc.cuilNormalized,
            ...personData
          }
        });

    const eventPerson = await prisma.eventPerson.upsert({
      where: {
        eventId_personId: {
          eventId: req.params.id,
          personId: person.id
        }
      },
      update: {},
      create: {
        eventId: req.params.id,
        personId: person.id,
        source: "manual"
      },
      include: { person: true }
    });

    await createAuditLog({
      req,
      action: "eventPerson.manualCreate",
      entityType: "eventPerson",
      entityId: eventPerson.id
    });
    res.status(201).json(eventPerson);
  } catch (error) {
    next(error);
  }
});

router.post(
  "/:id/people/accredit-bulk",
  requireRoles(...ACCREDIT_ROLES),
  validateBody(accreditBulkBodySchema),
  async (req, res, next) => {
    try {
      await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
      await assertEventAcceptingAccreditations(req.params.id);
      const event = await prisma.event.findUniqueOrThrow({
        where: { id: req.params.id },
        select: {
          id: true,
          kind: true,
          name: true,
          startAt: true,
          slug: true,
          enableMesas: true,
          enableGoogleSheets: true,
          mesaCount: true,
          googleSheetName: true,
          googleSpreadsheetId: true
        }
      });
      const ids = [...new Set(req.body.eventPersonIds as string[])];
      const accredited: string[] = [];
      const skipped: string[] = [];
      let assignedMesa: number | null = null;
      for (const eventPersonId of ids) {
        const result = await accreditEventPersonRecord({
          eventPersonId,
          eventId: req.params.id,
          userId: req.auth!.id,
          event,
          mesa: req.body.mesa,
          notes: req.body?.notes ?? null,
          skipIfAccredited: true
        });
        if (!result) {
          skipped.push(eventPersonId);
          continue;
        }
        accredited.push(eventPersonId);
        assignedMesa = result.assignedMesa;
      }
      await createAuditLog({
        req,
        action: "eventPerson.accreditBulk",
        entityType: "event",
        entityId: req.params.id,
        metadata: {
          accredited: accredited.length,
          skipped: skipped.length,
          ...(assignedMesa != null ? { assignedMesa: mesaLabel(assignedMesa) } : {})
        }
      });
      res.json({ accredited: accredited.length, skipped: skipped.length, accreditedIds: accredited });
    } catch (error) {
      next(error);
    }
  }
);

router.post("/:id/people/:eventPersonId/accredit", requireRoles(...ACCREDIT_ROLES), validateBody(accreditBodySchema), async (req, res, next) => {
  try {
    await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
    await assertEventAcceptingAccreditations(req.params.id);
    const event = await prisma.event.findUniqueOrThrow({
      where: { id: req.params.id },
      select: {
        id: true,
        kind: true,
        name: true,
        startAt: true,
        slug: true,
        enableMesas: true,
        enableGoogleSheets: true,
        mesaCount: true,
        googleSheetName: true,
        googleSpreadsheetId: true
      }
    });
    const result = await accreditEventPersonRecord({
      eventPersonId: req.params.eventPersonId,
      eventId: req.params.id,
      userId: req.auth!.id,
      event,
      mesa: req.body.mesa,
      notes: req.body?.notes ?? null
    });
    if (!result) throw new AppError("Persona ya acreditada", 409);
    await createAuditLog({
      req,
      action: "eventPerson.accredit",
      entityType: "eventPerson",
      entityId: result.eventPerson.id,
      metadata: result.assignedMesa != null ? { assignedMesa: mesaLabel(result.assignedMesa) } : undefined
    });
    res.json(result.eventPerson);
  } catch (error) {
    next(error);
  }
});

/** Revierte una acreditación: la persona vuelve a pendiente y permanece en la nómina. */
router.post(
  "/:id/people/:eventPersonId/unaccredit",
  requireRoles(...ACCREDIT_ROLES),
  async (req, res, next) => {
    try {
      await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
      const current = await prisma.eventPerson.findUniqueOrThrow({
        where: { id: req.params.eventPersonId }
      });
      if (current.eventId !== req.params.id) throw new AppError("Registro fuera de evento", 400);
      if (current.status !== EventPersonStatus.accredited) {
        throw new AppError("La persona no está acreditada", 400);
      }

      const eventPerson = await prisma.eventPerson.update({
        where: { id: current.id },
        data: buildUnaccreditData(current.extraData as Record<string, unknown> | null),
        include: { person: true, accreditedByUser: { select: { id: true, name: true } } }
      });

      await createAuditLog({
        req,
        action: "eventPerson.unaccredit",
        entityType: "eventPerson",
        entityId: eventPerson.id
      });
      res.json(eventPerson);
    } catch (error) {
      next(error);
    }
  }
);

/** Acta / minuta general del encuentro (pestaña Notas generales). */
router.patch(
  "/:id/meeting-minutes",
  requireRoles(...ACCREDIT_ROLES),
  validateBody(meetingMinutesBodySchema),
  async (req, res, next) => {
    try {
      await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
      const event = await prisma.event.findUniqueOrThrow({
        where: { id: req.params.id },
        select: { enableNotes: true }
      });
      if (!event.enableNotes) {
        throw new AppError("Este evento no tiene notas habilitadas", 400);
      }

      const meetingMinutes =
        req.body.meetingMinutes == null || String(req.body.meetingMinutes).trim() === ""
          ? null
          : String(req.body.meetingMinutes);

      const updated = await prisma.event.update({
        where: { id: req.params.id },
        data: { meetingMinutes }
      });

      await createAuditLog({
        req,
        action: "event.updateMeetingMinutes",
        entityType: "event",
        entityId: updated.id
      });
      res.json({ id: updated.id, meetingMinutes: updated.meetingMinutes });
    } catch (error) {
      next(error);
    }
  }
);

/** Nota operativa post-acreditación por persona (pestaña Notas). */
router.patch(
  "/:id/people/:eventPersonId/notes",
  requireRoles(...ACCREDIT_ROLES),
  validateBody(eventNotesBodySchema),
  async (req, res, next) => {
    try {
      await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
      const [event, current] = await Promise.all([
        prisma.event.findUniqueOrThrow({
          where: { id: req.params.id },
          select: { enableNotes: true }
        }),
        prisma.eventPerson.findUniqueOrThrow({
          where: { id: req.params.eventPersonId }
        })
      ]);
      if (!event.enableNotes) {
        throw new AppError("Este evento no tiene notas habilitadas", 400);
      }
      if (current.eventId !== req.params.id) throw new AppError("Registro fuera de evento", 400);
      if (current.status !== EventPersonStatus.accredited) {
        throw new AppError("Solo se pueden asignar notas a personas acreditadas", 400);
      }

      const note =
        req.body.eventNotes == null || String(req.body.eventNotes).trim() === ""
          ? null
          : String(req.body.eventNotes).trim();

      const eventPerson = await prisma.eventPerson.update({
        where: { id: current.id },
        data: { eventNotes: note },
        include: { person: true, accreditedByUser: { select: { id: true, name: true } } }
      });

      await createAuditLog({
        req,
        action: "eventPerson.updateNotes",
        entityType: "eventPerson",
        entityId: eventPerson.id
      });
      res.json(eventPerson);
    } catch (error) {
      next(error);
    }
  }
);

router.post("/:id/people/:eventPersonId/reaccredit", requireRoles(...MANAGE_EVENT_ROLES), async (req, res, next) => {
  try {
    await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
    await assertEventAcceptingAccreditations(req.params.id);
    const reason = z.string().min(5).parse(req.body?.reason);
    const eventPerson = await prisma.eventPerson.findUniqueOrThrow({
      where: { id: req.params.eventPersonId }
    });

    await prisma.accreditationOverride.create({
      data: {
        eventPersonId: eventPerson.id,
        reason,
        createdByUserId: req.auth!.id
      }
    });
    const updated = await prisma.eventPerson.update({
      where: { id: eventPerson.id },
      data: {
        status: "accredited",
        accreditedAt: new Date(),
        accreditedByUserId: req.auth!.id,
        accreditationNotes: reason
      },
      include: { person: true, accreditedByUser: { select: { id: true, name: true } } }
    });
    await createAuditLog({
      req,
      action: "eventPerson.reaccredit",
      entityType: "eventPerson",
      entityId: updated.id,
      metadata: { reason }
    });
    res.json(updated);
  } catch (error) {
    next(error);
  }
});

router.get("/:id/activity", async (req, res, next) => {
  try {
    await ensureAccess(req.params.id, req.auth!.id, req.auth!.role);
    const activity = await prisma.auditLog.findMany({
      where: {
        OR: [
          { entityType: "event", entityId: req.params.id },
          { entityType: "eventPerson" }
        ]
      },
      include: { user: { select: { id: true, name: true } } },
      orderBy: { createdAt: "desc" },
      take: 100
    });
    res.json(activity);
  } catch (error) {
    next(error);
  }
});

export const eventsRoutes = router;
