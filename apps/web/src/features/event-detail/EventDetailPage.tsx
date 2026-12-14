import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis
} from "recharts";
import { api } from "../../lib/api";
import { useLastEvent } from "../../lib/lastEventContext";
import { ManualPersonForm } from "../../components/ManualPersonForm";
import { ImportWizard } from "../../components/ImportWizard";
import { ActivityTimeline } from "../../components/ActivityTimeline";
import { DataTable } from "../../components/DataTable";
import { RoleGuard } from "../../components/RoleGuard";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { ConfirmTypeDialog } from "../../components/ConfirmTypeDialog";
import type { AccreditationDisplayColumn, DirectoryPersonDto, DirectorySearchResult, EventReferenteGroupDto, EventReferenteListItemDto, MesaStatRowDto, MesaStatsDto, VecinoDirectoryPersonDto } from "@gcba/shared";
import { displayPersonDocument, documentColumnLabel, resolveAccreditationDisplayColumns } from "@gcba/shared";
import {
  downloadAccreditedXlsx,
  downloadAcreditadosMysqlXlsx,
  downloadEventTwoSheetsXlsx,
  downloadGroupedXlsx,
  downloadPeopleBaseXlsx
} from "../../lib/downloadExport";
import { Icon } from "../../components/Icon";
import { useAuth } from "../auth/auth-context";
import { EventAccessConfig } from "./EventAccessConfig";
import { VecinoMesasPanel } from "./VecinoMesasPanel";
import { EventNotesPanel } from "./EventNotesPanel";

type EventPerson = {
  id: string;
  status: "pending" | "accredited";
  source: "manual" | "imported";
  accreditedAt: string | null;
  extraData?: Record<string, unknown> | null;
  person: {
    cuilNormalized: string;
    firstName: string;
    lastName: string;
    dni: string | null;
    company: string | null;
    position: string | null;
    address?: string | null;
    comuna?: string | null;
    phone?: string | null;
    email?: string | null;
    notes?: string | null;
  };
};

function readAccreditationColumns(raw: unknown): AccreditationDisplayColumn[] {
  if (!Array.isArray(raw)) return [];
  const columns: AccreditationDisplayColumn[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const header = String((item as { header?: unknown }).header ?? "").trim();
    if (!header) continue;
    const fieldRaw = (item as { field?: unknown }).field;
    const field = typeof fieldRaw === "string" && fieldRaw.trim() ? fieldRaw.trim() : null;
    columns.push({ header, field });
  }
  return columns;
}

function extraDataLookup(extra: Record<string, unknown>, header: string): unknown {
  if (Object.prototype.hasOwnProperty.call(extra, header)) {
    const direct = extra[header];
    if (direct != null && String(direct).trim() !== "") return direct;
  }
  const want = header
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ");
  for (const [key, value] of Object.entries(extra)) {
    if (value == null || String(value).trim() === "") continue;
    const got = key
      .trim()
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/\s+/g, " ");
    if (got === want) return value;
  }
  return extra[header];
}

function accreditationColumnValue(
  row: Pick<EventPerson, "person" | "extraData" | "source">,
  column: AccreditationDisplayColumn
): unknown {
  const person = row.person;
  const extra = row.extraData ?? {};
  const fromExtra = extraDataLookup(extra, column.header);
  switch (column.field) {
    case "email":
      return person.email ?? fromExtra;
    case "telefono":
      return person.phone ?? fromExtra;
    case "empresa":
      return person.company ?? fromExtra;
    case "cargo":
      return person.position ?? fromExtra;
    case "notes":
      return person.notes ?? fromExtra;
    case "direccion":
      return person.address ?? extra.direccion ?? fromExtra;
    case "presente":
      return extra.presente ?? fromExtra;
    case "mesa":
      return extra.mesa ?? fromExtra;
    case "comuna":
      return person.comuna ?? fromExtra;
    case "dni":
      return person.dni ?? fromExtra;
    case "cuil":
    case "cuit":
      return person.cuilNormalized ?? fromExtra;
    case "origen":
      return row.source === "manual" ? "Fuera de base" : "Base importada";
    default:
      return fromExtra;
  }
}

function displayOrDash(value: unknown): string {
  if (value == null || String(value).trim() === "") return "—";
  return String(value);
}

function vecinoMesaFromExtra(extraData?: Record<string, unknown> | null): string {
  return displayOrDash(extraData?.mesa);
}

function MesaSelect({
  mesaCount,
  value,
  onChange,
  id,
  mesaStats,
  showCountsSummary = false,
  prominent = false
}: {
  mesaCount: number;
  value: string;
  onChange: (value: string) => void;
  id: string;
  mesaStats?: MesaStatRowDto[];
  showCountsSummary?: boolean;
  prominent?: boolean;
}) {
  const countByMesa = useMemo(() => {
    const map = new Map<number, number>();
    for (const row of mesaStats ?? []) {
      map.set(row.mesaNumber, row.accredited);
    }
    return map;
  }, [mesaStats]);

  const mesaLabel = (n: number) => {
    const count = countByMesa.get(n) ?? 0;
    const people = count === 1 ? "1 persona" : `${count} personas`;
    return `Mesa ${n} (${people})`;
  };

  return (
    <div className={prominent ? "mesa-select mesa-select--prominent" : "mesa-select"}>
      <label className="label-md field-label mesa-select__label" htmlFor={id}>
        {prominent ? (
          <>
            <span className="mesa-select__icon" aria-hidden="true">
              <Icon name="table_restaurant" />
            </span>
            <span>
              <strong>Elegí una mesa</strong>
              <small>Obligatorio para completar la acreditación</small>
            </span>
          </>
        ) : (
          "Mesa"
        )}
      </label>
      <select
        id={id}
        className={`input input--boxed mesa-select__control${value ? " mesa-select__control--selected" : ""}`}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-required={prominent}
      >
        <option value="">— Seleccioná una mesa —</option>
        {Array.from({ length: mesaCount }, (_, i) => i + 1).map((n) => (
          <option key={n} value={String(n)}>
            {mesaStats ? mesaLabel(n) : `Mesa ${n}`}
          </option>
        ))}
      </select>
      {prominent ? (
        value ? (
          <p className="mesa-select__status mesa-select__status--ready">
            <Icon name="check_circle" />
            Mesa {value} seleccionada
          </p>
        ) : (
          <p className="mesa-select__status mesa-select__status--required">
            Seleccioná la mesa antes de registrar a la persona.
          </p>
        )
      ) : null}
      {showCountsSummary && mesaStats && mesaStats.length > 0 ? (
        <div className="mesa-select-summary" aria-label="Personas por mesa">
          {mesaStats.map((row) => (
            <span key={row.mesaNumber} className="mesa-select-summary__chip">
              M{row.mesaNumber}: <strong>{row.accredited}</strong>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

type EventStats = {
  pending?: number;
  manual?: number;
  accredited?: number;
  importedInBase?: number;
  accreditedImported?: number;
  accreditedManual?: number;
};

/** Paleta para tortas / barras (contrasta sobre fondo oscuro del tema) */
const CHART_COLORS = ["#4a9eff", "#5ce0a8", "#e8b86d", "#c084fc", "#f472b6"];

const MONTH_SHORT_AR = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];

/**
 * Formatea los buckets devueltos por `/stats/timeline`.
 * El backend manda strings `"YYYY-MM-DDTHH:mm"` ya en hora local Argentina
 * (cada 15 minutos), así que no aplicamos otra zona horaria al renderizar.
 */
function formatTimelineTick(raw: string) {
  if (typeof raw !== "string") return String(raw ?? "");
  const localMatch = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(raw);
  if (localMatch) {
    const [, , mm, dd, hh, mi] = localMatch;
    const month = MONTH_SHORT_AR[Number(mm) - 1] ?? mm;
    return `${dd}-${month}, ${hh}:${mi}`;
  }
  try {
    return new Date(raw).toLocaleString("es-AR", {
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      timeZone: "America/Argentina/Buenos_Aires"
    });
  } catch {
    return raw;
  }
}

const tabs = [
  "Acreditar",
  "Personas",
  "Grupos",
  "Acreditados",
  "Fuera de base",
  "Descargas",
  "Importar XLSX",
  "Actividad",
  "Dashboard",
  "Notas",
  "Configuración"
] as const;

const TAB_TO_SLUG: Record<(typeof tabs)[number], string> = {
  Acreditar: "terminal",
  Personas: "personas",
  Grupos: "grupos",
  Acreditados: "acreditados",
  "Fuera de base": "fuera-de-base",
  Descargas: "descargas",
  "Importar XLSX": "importar",
  Actividad: "actividad",
  Dashboard: "metricas",
  Notas: "notas",
  Configuración: "config"
};

const SLUG_TO_TAB: Record<string, (typeof tabs)[number]> = {
  terminal: "Acreditar",
  personas: "Personas",
  grupos: "Grupos",
  acreditados: "Acreditados",
  "fuera-de-base": "Fuera de base",
  descargas: "Descargas",
  importar: "Importar XLSX",
  actividad: "Actividad",
  metricas: "Dashboard",
  notas: "Notas",
  config: "Configuración"
};

function FueraDeBaseSuccessCard({
  person
}: {
  person: { firstName: string; lastName: string; document: string };
}) {
  const name = [person.lastName, person.firstName].filter(Boolean).join(", ");
  return (
    <div id="fuera-base-success-card" className="fuera-base-success-card" role="status">
      <p className="fuera-base-success-card__kicker">
        <Icon name="verified" filled />
        Listo
      </p>
      <h4 className="fuera-base-success-card__title">Acreditado fuera de base</h4>
      {name ? <p className="fuera-base-success-card__name">{name}</p> : null}
      {person.document ? <p className="fuera-base-success-card__doc">{person.document}</p> : null}
      <p className="fuera-base-success-card__hint">Se acreditó fuera de base correctamente.</p>
    </div>
  );
}

function ReferenteAccreditSuccessCard({
  name,
  accreditedCount
}: {
  name: string;
  accreditedCount: number;
}) {
  return (
    <div className="fuera-base-success-card" role="status">
      <p className="fuera-base-success-card__kicker">
        <Icon name="verified" filled />
        Listo
      </p>
      <h4 className="fuera-base-success-card__title">Grupo acreditado</h4>
      <p className="fuera-base-success-card__name">{name}</p>
      <p className="fuera-base-success-card__hint">
        Se acreditaron {accreditedCount} persona{accreditedCount === 1 ? "" : "s"} (titular y a cargo).
      </p>
    </div>
  );
}

export function EventDetailPage() {
  const { user } = useAuth();
  const { setLastEventId } = useLastEvent();
  const { id = "" } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const slug = searchParams.get("tab") || "terminal";
  const tab = SLUG_TO_TAB[slug] ?? "Acreditar";
  const [selected, setSelected] = useState<EventPerson | null>(null);
  const [showConfirm, setShowConfirm] = useState(false);
  const [showDirectoryFueraConfirm, setShowDirectoryFueraConfirm] = useState(false);
  const [accreditMesa, setAccreditMesa] = useState("");
  const [fueraManualMesa, setFueraManualMesa] = useState("");
  const [showFueraDeBaseModal, setShowFueraDeBaseModal] = useState(false);
  const [showFueraManualForm, setShowFueraManualForm] = useState(false);
  const [fueraDeBaseSuccess, setFueraDeBaseSuccess] = useState<{
    firstName: string;
    lastName: string;
    document: string;
  } | null>(null);
  const [selectedReferenteId, setSelectedReferenteId] = useState<string | null>(null);
  const [referenteCheckedIds, setReferenteCheckedIds] = useState<Set<string>>(new Set());
  const [showReferenteConfirm, setShowReferenteConfirm] = useState(false);
  const [referenteSuccess, setReferenteSuccess] = useState<{ name: string; accreditedCount: number } | null>(null);
  const [gruposFilter, setGruposFilter] = useState("");
  const [lastSearchedCuil, setLastSearchedCuil] = useState("");
  const [uiNotice, setUiNotice] = useState<string | null>(null);
  const [uiNoticeIsError, setUiNoticeIsError] = useState(false);
  const [liveSearchInput, setLiveSearchInput] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [searchedOnce, setSearchedOnce] = useState(false);
  const [showDeleteEvent, setShowDeleteEvent] = useState(false);
  const [showArchiveToSheets, setShowArchiveToSheets] = useState(false);
  const [downloadingAcreditadosBase, setDownloadingAcreditadosBase] = useState(false);
  const [deletePersonTarget, setDeletePersonTarget] = useState<{
    id: string;
    label: string;
  } | null>(null);
  const [unaccreditPersonTarget, setUnaccreditPersonTarget] = useState<{
    id: string;
    label: string;
  } | null>(null);
  const [bulkDeleteScope, setBulkDeleteScope] = useState<
    "all" | "accredited" | "accredited_imported" | null
  >(null);
  const [showCloseEvent, setShowCloseEvent] = useState(false);
  const [showReopenEvent, setShowReopenEvent] = useState(false);
  const [downloadScope, setDownloadScope] = useState<"accredited" | "all">("accredited");
  const [downloadBusy, setDownloadBusy] = useState<string | null>(null);
  const navigate = useNavigate();
  const canManageEvent =
    user?.role === "SUPERADMIN" ||
    user?.role === "ADMIN_EVENTO" ||
    user?.role === "ADMIN_VECINOS";
  const editEventPath = `/eventos/${id}/editar`;

  useEffect(() => {
    if (!SLUG_TO_TAB[slug]) {
      setSearchParams({ tab: "terminal" }, { replace: true });
    }
  }, [slug, setSearchParams]);

  useEffect(() => {
    if (
      slug === "config" &&
      user?.role !== "SUPERADMIN" &&
      user?.role !== "ADMIN_VECINOS"
    ) {
      setSearchParams({ tab: "terminal" }, { replace: true });
    }
  }, [slug, user?.role, setSearchParams]);

  useEffect(() => {
    if (id) setLastEventId(id);
  }, [id, setLastEventId]);

  useEffect(() => {
    const handle = setTimeout(() => setDebouncedSearch(liveSearchInput.trim()), 220);
    return () => clearTimeout(handle);
  }, [liveSearchInput]);

  const setTab = (label: (typeof tabs)[number]) => {
    setSearchParams({ tab: TAB_TO_SLUG[label] });
  };

  const eventQuery = useQuery({
    queryKey: ["event", id],
    queryFn: async () => (await api.get(`/events/${id}`)).data
  });

  const eventKind = (eventQuery.data?.kind ?? "gcba") as "gcba" | "vecinos";
  const isVecinosEvent = eventKind === "vecinos";
  const savedAccreditationColumns = readAccreditationColumns(
    (eventQuery.data as { accreditationColumns?: unknown } | undefined)?.accreditationColumns
  );
  const accreditationColumns = resolveAccreditationDisplayColumns(eventKind, savedAccreditationColumns);
  const enableMesas = Boolean(eventQuery.data?.enableMesas);
  const googleSheetName = eventQuery.data?.googleSheetName as string | null | undefined;
  const canDownloadAcreditadosBase = Boolean(eventQuery.data?.canDownloadAcreditadosBase);

  const downloadAcreditadosBase = async () => {
    setDownloadingAcreditadosBase(true);
    try {
      await downloadAcreditadosMysqlXlsx(id);
    } catch (error: unknown) {
      const message =
        (error as { response?: { data?: { message?: string } } }).response?.data?.message ??
        (error instanceof Error ? error.message : null) ??
        "No se pudo descargar la base de ACREDITADOS.";
      setUiNoticeIsError(true);
      setUiNotice(message);
    } finally {
      setDownloadingAcreditadosBase(false);
    }
  };
  const dataOffloaded = Boolean(
    eventQuery.data?.dataOffloaded || eventQuery.data?.status === "archived"
  );
  const enableNotes = Boolean(eventQuery.data?.enableNotes);
  const enableReferentes = Boolean(eventQuery.data?.enableReferentes);
  const mesaCount = eventQuery.data?.mesaCount ?? 0;
  const mesasRequired = enableMesas && mesaCount > 0;

  const mesasStatsQuery = useQuery({
    queryKey: ["mesas", id],
    queryFn: async () => (await api.get<MesaStatsDto>(`/events/${id}/mesas/stats`)).data,
    enabled: enableMesas && mesasRequired && (tab === "Acreditar" || tab === "Fuera de base"),
    refetchInterval: 15_000
  });

  const mesaStatsRows = mesasStatsQuery.data?.mesas ?? [];
  const canConfigureMesas =
    enableMesas &&
    Boolean(user?.role && ["SUPERADMIN", "ADMIN_EVENTO", "ADMIN_VECINOS", "ACREDITADOR"].includes(user.role));

  const visibleTabs = useMemo(() => {
    let list: (typeof tabs)[number][] =
      user?.role === "SUPERADMIN"
        ? [...tabs]
        : user?.role === "ADMIN_VECINOS" && isVecinosEvent
          ? [...tabs]
          : tabs.filter((t) => t !== "Configuración");
    if (!enableNotes) {
      list = list.filter((t) => t !== "Notas");
    }
    if (!enableReferentes) {
      list = list.filter((t) => t !== "Grupos");
    }
    if (dataOffloaded) {
      const archivedTabs = new Set<(typeof tabs)[number]>(["Dashboard", "Notas", "Configuración"]);
      list = list.filter((t) => archivedTabs.has(t));
    }
    return list;
  }, [user?.role, isVecinosEvent, enableNotes, enableReferentes, dataOffloaded]);

  useEffect(() => {
    if (tab === "Notas" && eventQuery.data && !eventQuery.data.enableNotes) {
      setSearchParams({ tab: "terminal" }, { replace: true });
    }
  }, [tab, eventQuery.data, setSearchParams]);

  useEffect(() => {
    if (tab === "Grupos" && eventQuery.data && !eventQuery.data.enableReferentes) {
      setSearchParams({ tab: "personas" }, { replace: true });
    }
  }, [tab, eventQuery.data, setSearchParams]);

  useEffect(() => {
    if (!dataOffloaded) return;
    const allowed = new Set(["Dashboard", "Notas", "Configuración"]);
    if (!allowed.has(tab)) {
      setSearchParams({ tab: "metricas" }, { replace: true });
    }
  }, [dataOffloaded, tab, setSearchParams]);

  const peopleQuery = useQuery({
    queryKey: ["people", id, "list"],
    queryFn: async () =>
      (await api.get(`/events/${id}/people?page=1&pageSize=5000`)).data as {
        total: number;
        rows: Array<{
          id: string;
          status: string;
          source: string;
          person: { cuilNormalized: string; lastName: string; firstName: string };
        }>;
      },
    enabled: Boolean(id) && eventQuery.isSuccess && !dataOffloaded
  });
  const activityQuery = useQuery({
    queryKey: ["activity", id],
    queryFn: async () => (await api.get(`/events/${id}/activity`)).data,
    enabled: Boolean(id) && eventQuery.isSuccess && !dataOffloaded
  });
  const statsQuery = useQuery({
    queryKey: ["stats", id],
    queryFn: async () => (await api.get(`/events/${id}/stats`)).data
  });
  const timelineQuery = useQuery({
    queryKey: ["timeline", id],
    queryFn: async () => (await api.get(`/events/${id}/stats/timeline`)).data,
    enabled: tab === "Dashboard"
  });
  const rankingQuery = useQuery({
    queryKey: ["ranking", id],
    queryFn: async () => (await api.get(`/events/${id}/stats/by-user`)).data,
    enabled: tab === "Dashboard"
  });
  type AccreditedRow = {
    id: string;
    person: {
      cuilNormalized: string;
      lastName: string;
      firstName: string;
      dni: string | null;
      email: string | null;
      phone: string | null;
      company: string | null;
      position: string | null;
    };
    source: string;
    status: string;
    accreditedAt: string | null;
    accreditedByUser: { name: string } | null;
    extraData?: Record<string, unknown> | null;
  };

  const accreditedImportedQuery = useQuery({
    queryKey: ["people", id, "accredited", "imported"],
    queryFn: async () =>
      (await api.get(
        `/events/${id}/people?status=accredited&source=imported&page=1&pageSize=5000`
      )).data as { total: number; rows: AccreditedRow[] },
    enabled: tab === "Acreditados"
  });

  const accreditedManualQuery = useQuery({
    queryKey: ["people", id, "accredited", "manual"],
    queryFn: async () =>
      (await api.get(
        `/events/${id}/people?status=accredited&source=manual&page=1&pageSize=5000`
      )).data as { total: number; rows: AccreditedRow[] },
    enabled: tab === "Fuera de base"
  });

  type BreakdownResult = {
    by: string;
    scope: "accredited" | "all";
    total: number;
    groups: Array<{ key: string; count: number }>;
    eventKind?: "gcba" | "vecinos";
  };

  const comunaBreakdownQuery = useQuery({
    queryKey: ["breakdown", id, "comuna", downloadScope],
    queryFn: async () =>
      (await api.get(`/events/${id}/people/breakdown?by=comuna&scope=${downloadScope}`)).data as BreakdownResult,
    enabled: tab === "Descargas" && isVecinosEvent
  });

  const mesaBreakdownQuery = useQuery({
    queryKey: ["breakdown", id, "mesa", downloadScope],
    queryFn: async () =>
      (await api.get(`/events/${id}/people/breakdown?by=mesa&scope=${downloadScope}`)).data as BreakdownResult,
    enabled: tab === "Descargas" && isVecinosEvent
  });

  const ministerioBreakdownQuery = useQuery({
    queryKey: ["breakdown", id, "ministerio", downloadScope],
    queryFn: async () =>
      (await api.get(`/events/${id}/people/breakdown?by=ministerio&scope=${downloadScope}`)).data as BreakdownResult,
    enabled: tab === "Descargas" && !isVecinosEvent
  });

  const rolBreakdownQuery = useQuery({
    queryKey: ["breakdown", id, "rol", downloadScope],
    queryFn: async () =>
      (await api.get(`/events/${id}/people/breakdown?by=rol&scope=${downloadScope}`)).data as BreakdownResult,
    enabled: tab === "Descargas" && !isVecinosEvent
  });

  type LiveSearchRow = {
    id: string;
    status: "pending" | "accredited";
    source: "manual" | "imported";
    accreditedAt: string | null;
    extraData?: Record<string, unknown> | null;
    person: {
      cuilNormalized: string;
      firstName: string;
      lastName: string;
      dni: string | null;
      company: string | null;
      position: string | null;
      address?: string | null;
      comuna?: string | null;
      phone?: string | null;
      email?: string | null;
    };
  };

  const livePeopleQuery = useQuery({
    queryKey: ["people", id, "live", debouncedSearch, enableReferentes],
    queryFn: async () =>
      (await api.get(
        `/events/${id}/people?q=${encodeURIComponent(debouncedSearch)}&page=1&pageSize=5000${
          enableReferentes ? "&excludeReferentes=true" : ""
        }`
      )).data as {
        total: number;
        rows: LiveSearchRow[];
      },
    enabled: tab === "Acreditar" && debouncedSearch.length >= 2
  });

  const liveRows = useMemo(() => (livePeopleQuery.data?.rows ?? []) as LiveSearchRow[], [livePeopleQuery.data?.rows]);

  const referentesQuery = useQuery({
    queryKey: ["referentes", id, debouncedSearch],
    queryFn: async () =>
      (
        await api.get<{ total: number; rows: EventReferenteListItemDto[] }>(
          `/events/${id}/referentes?q=${encodeURIComponent(debouncedSearch)}`
        )
      ).data,
    enabled: tab === "Acreditar" && enableReferentes && debouncedSearch.length >= 2
  });
  const referenteRows = referentesQuery.data?.rows ?? [];

  const gruposListQuery = useQuery({
    queryKey: ["referentes", id, "all"],
    queryFn: async () =>
      (await api.get<{ total: number; rows: EventReferenteListItemDto[] }>(`/events/${id}/referentes`)).data,
    enabled: tab === "Grupos" && enableReferentes && !dataOffloaded
  });
  const gruposRows = gruposListQuery.data?.rows ?? [];
  const filteredGruposRows = useMemo(() => {
    const q = gruposFilter.trim().toLocaleLowerCase("es-AR");
    if (!q) return gruposRows;
    return gruposRows.filter(
      (row) =>
        row.name.toLocaleLowerCase("es-AR").includes(q) ||
        row.email.toLocaleLowerCase("es-AR").includes(q) ||
        (row.phone ?? "").includes(q)
    );
  }, [gruposRows, gruposFilter]);

  const referenteGroupQuery = useQuery({
    queryKey: ["referente", id, selectedReferenteId],
    queryFn: async () =>
      (await api.get<EventReferenteGroupDto>(`/events/${id}/referentes/${selectedReferenteId}`)).data,
    enabled:
      enableReferentes &&
      Boolean(selectedReferenteId) &&
      (tab === "Acreditar" || tab === "Grupos")
  });

  useEffect(() => {
    const people = referenteGroupQuery.data?.people ?? [];
    setReferenteCheckedIds(new Set(people.filter((p) => p.status === "pending").map((p) => p.id)));
  }, [referenteGroupQuery.data]);
  const normalizedDigits = debouncedSearch.replace(/\D/g, "");
  const isExactDocumentSearch =
    normalizedDigits.length === 11 || (normalizedDigits.length >= 6 && normalizedDigits.length <= 8);
  const exactCuilQuery = useQuery({
    queryKey: ["people", id, "searchByCuil", normalizedDigits],
    queryFn: async (): Promise<DirectorySearchResult | null> => {
      try {
        const { data } = await api.get<DirectorySearchResult>(
          `/events/${id}/people/search?cuil=${encodeURIComponent(normalizedDigits)}`
        );
        return data;
      } catch (err) {
        const status = (err as { response?: { status?: number } }).response?.status;
        if (status === 404) return { inEvent: false, fromDirectory: false };
        throw err;
      }
    },
    enabled: tab === "Acreditar" && isExactDocumentSearch
  });

  const exactEventPerson = useMemo(() => {
    const data = exactCuilQuery.data;
    return data && data.inEvent ? (data.eventPerson as EventPerson) : null;
  }, [exactCuilQuery.data]);

  /** Búsqueda por nombre/apellido en el directorio (personas fuera de la base del evento). */
  const directoryNameQuery = useQuery({
    queryKey: ["directory", id, "byName", debouncedSearch],
    queryFn: async () =>
      (
        await api.get<
          | { directoryKind: "gcba"; rows: DirectoryPersonDto[] }
          | { directoryKind: "vecinos"; rows: VecinoDirectoryPersonDto[] }
        >(`/events/${id}/directory/search?q=${encodeURIComponent(debouncedSearch)}`)
      ).data,
    enabled: tab === "Acreditar" && !isExactDocumentSearch && /[a-zA-ZÀ-ÿ]{2,}/.test(debouncedSearch) && debouncedSearch.length >= 3
  });

  const directoryNameMatches = useMemo((): Extract<DirectorySearchResult, { fromDirectory: true }>[] => {
    const data = directoryNameQuery.data;
    if (!data || isExactDocumentSearch) return [];
    return data.directoryKind === "vecinos"
      ? data.rows.map((p) => ({ inEvent: false as const, fromDirectory: true as const, directoryKind: "vecinos" as const, directoryPerson: p }))
      : data.rows.map((p) => ({ inEvent: false as const, fromDirectory: true as const, directoryKind: "gcba" as const, directoryPerson: p }));
  }, [directoryNameQuery.data, isExactDocumentSearch]);

  const [selectedDirectoryKey, setSelectedDirectoryKey] = useState<string | null>(null);
  const directoryMatchKey = (m: Extract<DirectorySearchResult, { fromDirectory: true }>) =>
    m.directoryKind === "vecinos" ? `v:${m.directoryPerson.dni}` : `g:${m.directoryPerson.cuilNormalized}`;

  useEffect(() => {
    setSelectedDirectoryKey(null);
  }, [debouncedSearch]);

  const directoryMatch = useMemo((): Extract<DirectorySearchResult, { fromDirectory: true }> | null => {
    const data = exactCuilQuery.data;
    if (data && !data.inEvent && data.fromDirectory) return data;
    if (selectedDirectoryKey) {
      return directoryNameMatches.find((m) => directoryMatchKey(m) === selectedDirectoryKey) ?? null;
    }
    return null;
  }, [exactCuilQuery.data, selectedDirectoryKey, directoryNameMatches]);

  const directoryManualPayload = useMemo((): { cuilNormalized?: string; dni?: string } | null => {
    if (!directoryMatch) return null;
    if (directoryMatch.directoryKind === "vecinos") {
      return { dni: directoryMatch.directoryPerson.dni };
    }
    return { cuilNormalized: directoryMatch.directoryPerson.cuilNormalized };
  }, [directoryMatch]);

  const displayRows = useMemo(() => {
    if (liveRows.length > 0) return liveRows;
    // El titular de un grupo no se acredita como persona suelta: va por la tarjeta de grupo.
    if (
      isExactDocumentSearch &&
      exactEventPerson &&
      !(enableReferentes && (exactEventPerson as EventPerson & { isReferente?: boolean }).isReferente)
    ) {
      return [exactEventPerson as unknown as LiveSearchRow];
    }
    return [];
  }, [liveRows, exactEventPerson, isExactDocumentSearch, enableReferentes]);

  /**
   * Al cambiar la búsqueda, la persona previamente seleccionada puede no estar más
   * entre los resultados (e incluso podría aparecer una persona del directorio GCBA).
   * Limpiamos el detalle anterior para evitar que se mezcle con la nueva búsqueda.
   */
  useEffect(() => {
    if (!selected) return;
    if (debouncedSearch.length < 2) {
      setSelected(null);
      return;
    }
    if (directoryMatch) {
      setSelected(null);
      return;
    }
    const stillVisible = displayRows.some((row) => row.id === selected.id);
    if (!stillVisible) setSelected(null);
  }, [debouncedSearch, directoryMatch, displayRows, selected]);

  useEffect(() => {
    if (!selectedReferenteId) return;
    if (debouncedSearch.length < 2) {
      setSelectedReferenteId(null);
      return;
    }
    const stillVisible = referenteRows.some((row) => row.id === selectedReferenteId);
    if (!stillVisible) setSelectedReferenteId(null);
  }, [debouncedSearch, referenteRows, selectedReferenteId]);

  /** Limpia por completo la búsqueda y el detalle de la pestaña Acreditar. */
  const clearLiveSearch = () => {
    setLiveSearchInput("");
    setDebouncedSearch("");
    setLastSearchedCuil("");
    setSelected(null);
    setSelectedReferenteId(null);
    setReferenteSuccess(null);
    setSearchedOnce(false);
    setUiNotice(null);
    setAccreditMesa("");
  };

  useEffect(() => {
    if (!fueraDeBaseSuccess || !showFueraDeBaseModal) return;
    document.getElementById("fuera-base-success-card")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [fueraDeBaseSuccess, showFueraDeBaseModal]);

  useEffect(() => {
    setAccreditMesa("");
  }, [selected?.id, directoryMatch?.directoryPerson]);

  useEffect(() => {
    if (showConfirm && mesasRequired) {
      void queryClient.invalidateQueries({ queryKey: ["mesas", id] });
    }
  }, [showConfirm, mesasRequired, id, queryClient]);
  const accreditMutation = useMutation({
    mutationFn: async (mesa?: number) =>
      (
        await api.post<EventPerson>(`/events/${id}/people/${selected?.id}/accredit`, {
          ...(mesa != null ? { mesa } : {})
        })
      ).data,
    onSuccess: (data) => {
      setShowConfirm(false);
      setAccreditMesa("");
      const mesa = vecinoMesaFromExtra(data.extraData);
      setUiNotice(
        isVecinosEvent && mesa !== "—"
          ? `Persona acreditada. Asignada a mesa ${mesa}.`
          : "Persona acreditada correctamente."
      );
      setSelected(data);
      queryClient.invalidateQueries({ queryKey: ["people", id] });
      queryClient.invalidateQueries({ queryKey: ["people", id, "accredited"] });
      queryClient.invalidateQueries({ queryKey: ["people", id, "live"] });
      queryClient.invalidateQueries({ queryKey: ["stats", id] });
      queryClient.invalidateQueries({ queryKey: ["mesas", id] });
    }
  });
  const accreditBulkMutation = useMutation({
    mutationFn: async (payload: { eventPersonIds: string[]; mesa?: number }) =>
      (
        await api.post<{ accredited: number; skipped: number }>(`/events/${id}/people/accredit-bulk`, payload)
      ).data,
    onSuccess: (data) => {
      const group = referenteGroupQuery.data;
      setReferenteSuccess({
        name: group?.name ?? "Titular",
        accreditedCount: data.accredited
      });
      setShowReferenteConfirm(false);
      setAccreditMesa("");
      setSelected(null);
      setUiNotice(null);
      void queryClient.invalidateQueries({ queryKey: ["people", id] });
      void queryClient.invalidateQueries({ queryKey: ["people", id, "accredited"] });
      void queryClient.invalidateQueries({ queryKey: ["people", id, "live"] });
      void queryClient.invalidateQueries({ queryKey: ["referentes", id] });
      void queryClient.invalidateQueries({ queryKey: ["referente", id] });
      void queryClient.invalidateQueries({ queryKey: ["stats", id] });
      void queryClient.invalidateQueries({ queryKey: ["mesas", id] });
    }
  });
  const manualFromDirectoryMutation = useMutation({
    mutationFn: async (payload: { cuilNormalized?: string; dni?: string; mesa?: number }) => {
      const created = await api.post<{ id: string }>(`/events/${id}/people/manual-from-directory`, payload);
      await api.post(`/events/${id}/people/${created.data.id}/accredit`, {
        ...(payload.mesa != null ? { mesa: payload.mesa } : {})
      });
      return created.data;
    },
    onSuccess: () => {
      if (directoryMatch) {
        const person = directoryMatch.directoryPerson;
        setFueraDeBaseSuccess({
          firstName: person.firstName,
          lastName: person.lastName,
          document:
            directoryMatch.directoryKind === "vecinos"
              ? (person as VecinoDirectoryPersonDto).dni
              : (person as DirectoryPersonDto).cuilNormalized
        });
      }
      setSelected(null);
      setSelectedDirectoryKey(null);
      void queryClient.invalidateQueries({ queryKey: ["directory", id] });
      setShowDirectoryFueraConfirm(false);
      setAccreditMesa("");
      setLastSearchedCuil("");
      setLiveSearchInput("");
      setDebouncedSearch("");
      setUiNotice(null);
      void queryClient.invalidateQueries({ queryKey: ["mesas", id] });
      void queryClient.invalidateQueries({ queryKey: ["people", id] });
      void queryClient.invalidateQueries({ queryKey: ["people", id, "accredited"] });
      void queryClient.invalidateQueries({ queryKey: ["people", id, "live"] });
      void queryClient.invalidateQueries({ queryKey: ["people", id, "searchByCuil"] });
      void queryClient.invalidateQueries({ queryKey: ["stats", id] });
    }
  });

  const fueraTabManualAndAccreditMutation = useMutation({
    mutationFn: async ({ values, mesa }: { values: Record<string, unknown>; mesa?: number }) => {
      const created = await api.post<{ id: string }>(`/events/${id}/people/manual`, values);
      await api.post(`/events/${id}/people/${created.data.id}/accredit`, {
        ...(mesa != null ? { mesa } : {})
      });
      return created.data;
    },
    onSuccess: () => {
      setFueraManualMesa("");
      setUiNotice(
        mesasRequired ? "Persona registrada, acreditada y asignada a mesa." : "Persona registrada y acreditada fuera de base."
      );
      void queryClient.invalidateQueries({ queryKey: ["people", id] });
      void queryClient.invalidateQueries({ queryKey: ["people", id, "accredited"] });
      void queryClient.invalidateQueries({ queryKey: ["stats", id] });
      void queryClient.invalidateQueries({ queryKey: ["mesas", id] });
    }
  });

  const manualAndAccreditMutation = useMutation({
    mutationFn: async ({ values, mesa }: { values: Record<string, unknown>; mesa?: number }) => {
      const created = await api.post<{ id: string }>(`/events/${id}/people/manual`, values);
      await api.post(`/events/${id}/people/${created.data.id}/accredit`, {
        ...(mesa != null ? { mesa } : {})
      });
      return created.data;
    },
    onSuccess: (_data, variables) => {
      const values = variables.values;
      setFueraDeBaseSuccess({
        firstName: String(values.firstName ?? ""),
        lastName: String(values.lastName ?? ""),
        document: String(values.cuilRaw ?? "")
      });
      setShowConfirm(false);
      setAccreditMesa("");
      setSelected(null);
      setLiveSearchInput("");
      setDebouncedSearch("");
      setUiNotice(null);
      void queryClient.invalidateQueries({ queryKey: ["people", id] });
      void queryClient.invalidateQueries({ queryKey: ["people", id, "accredited"] });
      void queryClient.invalidateQueries({ queryKey: ["people", id, "live"] });
      void queryClient.invalidateQueries({ queryKey: ["stats", id] });
      void queryClient.invalidateQueries({ queryKey: ["mesas", id] });
    }
  });

  const peopleRows = peopleQuery.data?.rows ?? [];

  const invalidatePeopleData = () => {
    void queryClient.invalidateQueries({ queryKey: ["people", id] });
    void queryClient.invalidateQueries({ queryKey: ["people", id, "list"] });
    void queryClient.invalidateQueries({ queryKey: ["people", id, "live"] });
    void queryClient.invalidateQueries({ queryKey: ["people", id, "accredited"] });
    void queryClient.invalidateQueries({ queryKey: ["referentes", id] });
    void queryClient.invalidateQueries({ queryKey: ["stats", id] });
    void queryClient.invalidateQueries({ queryKey: ["event", id] });
  };

  const deletePersonMutation = useMutation({
    mutationFn: async (eventPersonId: string) => {
      await api.delete(`/events/${id}/people/${eventPersonId}`);
    },
    onSuccess: () => {
      setDeletePersonTarget(null);
      setSelected(null);
      setUiNotice("Persona quitada de la nómina del evento.");
      invalidatePeopleData();
    }
  });

  const unaccreditPersonMutation = useMutation({
    mutationFn: async (eventPersonId: string) => {
      await api.post(`/events/${id}/people/${eventPersonId}/unaccredit`);
    },
    onSuccess: () => {
      setUnaccreditPersonTarget(null);
      setUiNotice("Acreditación revertida. La persona volvió a estado pendiente.");
      invalidatePeopleData();
      void queryClient.invalidateQueries({ queryKey: ["mesas", id] });
    }
  });

  const bulkDeletePeopleMutation = useMutation({
    mutationFn: async (scope: "all" | "accredited" | "accredited_imported") => {
      const { data } = await api.delete<{ deleted?: number; unaccredited?: number }>(
        `/events/${id}/people/bulk`,
        { params: { scope } }
      );
      return data;
    },
    onSuccess: (data) => {
      setBulkDeleteScope(null);
      setSelected(null);
      if (data.unaccredited != null) {
        setUiNotice(
          data.unaccredited === 1
            ? "1 persona volvió a estado pendiente."
            : `${data.unaccredited} personas volvieron a estado pendiente.`
        );
      } else {
        setUiNotice(`Se eliminaron ${data.deleted ?? 0} registro(s) del evento.`);
      }
      invalidatePeopleData();
      void queryClient.invalidateQueries({ queryKey: ["mesas", id] });
    }
  });
  const stats = statsQuery.data as EventStats | undefined;

  const fastKpis = useMemo(
    () => [
      { label: "En base", value: eventQuery.data?.totalPeople ?? 0 },
      { label: "Acreditados", value: eventQuery.data?.accreditedPeople ?? 0 },
      { label: "Pendientes", value: stats?.pending ?? 0 },
      { label: "Manuales", value: stats?.manual ?? 0 }
    ],
    [eventQuery.data, stats]
  );

  const statusBarData = useMemo(
    () => [
      { estado: "Acreditados", cantidad: stats?.accredited ?? 0 },
      { estado: "Pendientes", cantidad: stats?.pending ?? 0 }
    ],
    [stats?.accredited, stats?.pending]
  );

  const originVolumeData = useMemo(() => {
    const imp = stats?.importedInBase ?? 0;
    const man = stats?.manual ?? 0;
    return [
      { name: "Base importada", value: imp },
      { name: "Alta manual", value: man }
    ].filter((d) => d.value > 0);
  }, [stats?.importedInBase, stats?.manual]);

  const accreditedByOriginData = useMemo(() => {
    const i = stats?.accreditedImported ?? 0;
    const m = stats?.accreditedManual ?? 0;
    return [
      { name: "Desde planilla", value: i },
      { name: "Fuera de base", value: m }
    ].filter((d) => d.value > 0);
  }, [stats?.accreditedImported, stats?.accreditedManual]);

  const rankingBarData = useMemo(() => {
    const rows = (rankingQuery.data ?? []) as { userName: string; count: number }[];
    return [...rows].reverse();
  }, [rankingQuery.data]);

  const deleteEventMutation = useMutation({
    mutationFn: async () => {
      await api.delete(`/events/${id}`);
    },
    onSuccess: () => {
      setShowDeleteEvent(false);
      void queryClient.invalidateQueries({ queryKey: ["events"] });
      navigate(user?.role === "SUPERADMIN" ? "/admin/eventos" : "/eventos");
    }
  });

  const archiveToSheetsMutation = useMutation({
    mutationFn: async () => {
      const { data } = await api.post(`/events/${id}/archive-to-sheets`);
      return data as { googleSheetUrl?: string | null; googleSheetName?: string | null };
    },
    onSuccess: (data) => {
      setShowArchiveToSheets(false);
      setUiNoticeIsError(false);
      setUiNotice(
        data.googleSheetName
          ? `Nómina exportada a MySQL ACREDITADOS (tabla ${data.googleSheetName}) y borrada del sistema.`
          : "Nómina volcada a MySQL ACREDITADOS y borrada del sistema."
      );
      void queryClient.invalidateQueries({ queryKey: ["event", id] });
      void queryClient.invalidateQueries({ queryKey: ["events"] });
      void queryClient.invalidateQueries({ queryKey: ["people", id] });
      void queryClient.invalidateQueries({ queryKey: ["stats", id] });
    },
    onError: (error: unknown) => {
      setShowArchiveToSheets(false);
      const message =
        (error as { response?: { data?: { message?: string } } }).response?.data?.message ??
        "No se pudo exportar a MySQL ACREDITADOS. La nómina no se borró.";
      setUiNoticeIsError(true);
      setUiNotice(message);
    }
  });

  const eventStatus = (eventQuery.data?.status ?? "draft") as "draft" | "active" | "closed" | "archived";
  const isAccreditationClosed = eventStatus === "closed" || eventStatus === "archived";
  const canForceArchiveToSheets = user?.role === "SUPERADMIN" && !eventQuery.data?.archivedToSheetsAt;

  const setEventStatusMutation = useMutation({
    mutationFn: async (status: "active" | "closed") => {
      const { data } = await api.patch(`/events/${id}`, { status });
      return data;
    },
    onSuccess: (_data, status) => {
      setShowCloseEvent(false);
      setShowReopenEvent(false);
      setUiNoticeIsError(false);
      setUiNotice(
        status === "closed"
          ? "Acreditación cerrada. Las personas ya no pueden ser acreditadas."
          : "Acreditación reabierta. Ya se puede volver a acreditar."
      );
      void queryClient.invalidateQueries({ queryKey: ["event", id] });
      void queryClient.invalidateQueries({ queryKey: ["events"] });
    }
  });

  if (eventQuery.isLoading) return <div className="page-state">Cargando evento...</div>;

  const eventHeaderBody = (
    <div className="event-summary">
      <div className="event-title">
        <p className="label-md event-detail-header__kicker">Evento seleccionado</p>
        <h1 className="display-sm">{eventQuery.data?.name}</h1>
        <p className="lead event-detail-header__lead">
          <span className="event-detail-header__desc">{eventQuery.data?.description ?? "Sin descripción"}</span>
          {isVecinosEvent ? (
            <span className="status-pill status-pill--active">Evento Vecinos</span>
          ) : (
            <span className="status-pill">Evento GCBA</span>
          )}
        </p>
        {isAccreditationClosed ? (
          <p className="message-warning event-detail-header__closed">
            {dataOffloaded
              ? googleSheetName
                ? `Evento archivado — la base está en ACREDITADOS (${googleSheetName}).`
                : "Evento archivado — la nómina operativa ya no está en la app."
              : "Acreditación cerrada — no se pueden registrar nuevas acreditaciones. Se puede consultar y exportar."}
          </p>
        ) : null}
        {canManageEvent ? (
          <div className="row gap event-detail-header__manage">
            <Link to={editEventPath} className="btn btn-secondary">
              <Icon name="edit" />
              Editar evento
            </Link>
            {dataOffloaded ? null : isAccreditationClosed ? (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setShowReopenEvent(true)}
                disabled={setEventStatusMutation.isPending}
              >
                <Icon name="lock_open" />
                Reabrir acreditación
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-secondary"
                style={{ color: "var(--error)" }}
                onClick={() => setShowCloseEvent(true)}
                disabled={setEventStatusMutation.isPending}
              >
                <Icon name="lock" />
                CERRAR ACREDITACIÓN
              </button>
            )}
            <button
              type="button"
              className="btn btn-secondary"
              style={{ color: "var(--error)" }}
              onClick={() => setShowDeleteEvent(true)}
            >
              <Icon name="delete" />
              Eliminar evento
            </button>
            {canForceArchiveToSheets ? (
              <button
                type="button"
                className="btn btn-secondary"
                style={{ color: "var(--error)" }}
                onClick={() => setShowArchiveToSheets(true)}
                disabled={archiveToSheetsMutation.isPending}
              >
                <Icon name="cloud_upload" />
                {archiveToSheetsMutation.isPending
                  ? "Exportando…"
                  : "Exportar a ACREDITADOS y borrar del sistema"}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="kpi-inline metrics">
        {fastKpis.map((item) => (
          <div key={item.label} className="kpi-chip metric-card">
            <p className="kpi-chip__label metric-label">{item.label}</p>
            <p className="kpi-chip__value metric-value">{item.value}</p>
          </div>
        ))}
      </div>
    </div>
  );

  return (
    <section className={`event-operation-page${tab === "Acreditar" && !dataOffloaded ? " event-operation-page--terminal" : ""}`}>
      {tab !== "Acreditar" ? <header className="card event-detail-header">{eventHeaderBody}</header> : null}
      {uiNotice ? (
        <p className={uiNoticeIsError ? "message-error" : "message-success"} style={{ marginBottom: "1rem" }}>
          {uiNotice}
        </p>
      ) : null}

      <div className={`tabs-strip${tab === "Acreditar" ? " tabs-strip--compact" : ""}`}>
        {visibleTabs.map((label) => (
          <button
            key={label}
            className={`tab-btn ${tab === label ? "active" : ""}`}
            onClick={() => setTab(label)}
            type="button"
          >
            {label}
          </button>
        ))}
        {canDownloadAcreditadosBase ? (
          <button
            className="tab-btn tab-btn--informe"
            type="button"
            onClick={() => void downloadAcreditadosBase()}
            disabled={downloadingAcreditadosBase}
            title="Descargar la nómina desde MySQL ACREDITADOS"
          >
            <Icon name="download" style={{ fontSize: "1.1rem", verticalAlign: "middle", marginRight: 4 }} />
            {downloadingAcreditadosBase ? "Descargando…" : "DESCARGAR BASE DE ACREDITADOS"}
          </button>
        ) : null}
        <Link className="tab-btn tab-btn--informe" to={`/events/${id}/informe`} title="Informe post-evento y PDF">
          <Icon name="description" style={{ fontSize: "1.1rem", verticalAlign: "middle", marginRight: 4 }} />
          Informe
        </Link>
      </div>
      {dataOffloaded ? (
        <div className="card" style={{ marginBottom: "1rem" }}>
          <p className="label-md" style={{ marginTop: 0 }}>
            Evento archivado
          </p>
          <p style={{ margin: "0.35rem 0 0.75rem", color: "var(--on-surface-variant)" }}>
            La nómina operativa se volcó a MySQL ACREDITADOS y ya no se puede acreditar ni importar.
          </p>
          {canDownloadAcreditadosBase ? (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void downloadAcreditadosBase()}
              disabled={downloadingAcreditadosBase}
            >
              <Icon name="download" />
              {downloadingAcreditadosBase ? "Descargando…" : "DESCARGAR BASE DE ACREDITADOS"}
            </button>
          ) : (
            <p className="message-warning" style={{ margin: 0 }}>
              No hay tabla asociada en ACREDITADOS. Revisá la configuración de MySQL.
            </p>
          )}
        </div>
      ) : null}

      {tab === "Acreditar" && !dataOffloaded ? (
        <section className="search-card accred-search-row">
          <section className="terminal-section card accred-search-card accred-search-card--main">
            <label className="label-md field-label search-label" htmlFor="live-cuil-search">
              Buscar en base
            </label>
            <div className="search-cuil-form__input-wrap search-input-wrap">
              <input
                id="live-cuil-search"
                autoFocus
                autoComplete="off"
                className="input cuil-mega search-input"
                placeholder={
                  enableReferentes
                    ? isVecinosEvent
                      ? "DNI / Apellido / titular / mail"
                      : "CUIL / DNI / Apellido / titular / mail"
                    : isVecinosEvent
                      ? "DNI / Apellido"
                      : "CUIL / DNI / Apellido"
                }
                value={liveSearchInput}
                onChange={(e) => {
                  setUiNotice(null);
                  setFueraDeBaseSuccess(null);
                  setReferenteSuccess(null);
                  setSearchedOnce(false);
                  setLiveSearchInput(e.target.value);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    clearLiveSearch();
                    return;
                  }
                  if (e.key !== "Enter") return;
                  if (isAccreditationClosed) return;
                  if (debouncedSearch.length < 2) return;
                  if (livePeopleQuery.isLoading || exactCuilQuery.isLoading) return;

                  if (
                    directoryManualPayload &&
                    displayRows.length === 0 &&
                    !manualFromDirectoryMutation.isPending
                  ) {
                    e.preventDefault();
                    setAccreditMesa("");
                    setShowDirectoryFueraConfirm(true);
                    return;
                  }

                  if (
                    !directoryMatch &&
                    displayRows.length === 0 &&
                    referenteRows.length === 0 &&
                    directoryNameMatches.length === 1
                  ) {
                    e.preventDefault();
                    setSelected(null);
                    setSelectedReferenteId(null);
                    setSelectedDirectoryKey(directoryMatchKey(directoryNameMatches[0]));
                    return;
                  }

                  if (enableReferentes && referenteRows.length === 1 && displayRows.length === 0) {
                    e.preventDefault();
                    setSelected(null);
                    setSelectedReferenteId(referenteRows[0].id);
                    setReferenteSuccess(null);
                    setSearchedOnce(true);
                    return;
                  }

                  // DNI/CUIL del titular: abrir el grupo aunque la búsqueda exacta lo traiga como persona.
                  if (enableReferentes && referenteRows.length === 1 && isExactDocumentSearch) {
                    e.preventDefault();
                    setSelected(null);
                    setSelectedReferenteId(referenteRows[0].id);
                    setReferenteSuccess(null);
                    setSearchedOnce(true);
                    return;
                  }

                  if (displayRows.length === 1) {
                    e.preventDefault();
                    const only = displayRows[0] as EventPerson;
                    setSelectedDirectoryKey(null);
                    setSelected(only);
                    setSelectedReferenteId(null);
                    setSearchedOnce(true);
                    setLastSearchedCuil(only.person.cuilNormalized);
                    if (only.status === "pending" && !accreditMutation.isPending) {
                      setShowConfirm(true);
                    }
                    return;
                  }
                }}
              />
              {liveSearchInput.length > 0 ? (
                <button
                  type="button"
                  className="search-cuil-form__clear"
                  aria-label="Borrar búsqueda"
                  title="Borrar búsqueda (Esc)"
                  onClick={() => {
                    clearLiveSearch();
                    const input = document.getElementById("live-cuil-search") as HTMLInputElement | null;
                    input?.focus();
                  }}
                >
                  <Icon name="close" style={{ fontSize: "1.75rem" }} />
                </button>
              ) : null}
              <div className="search-cuil-form__icon">
                <Icon name="search" style={{ fontSize: "2rem", color: "var(--secondary-container)" }} />
              </div>
            </div>
            <p className="search-cuil-form__hint search-help">
              {enableReferentes
                ? "Buscá un grupo por titular (nombre o mail) o una persona suelta. Enter acredita si hay un solo resultado."
                : "Buscá una persona de la base y tocá Enter para acreditarla (o usá el botón rojo)."}
            </p>
          </section>
          <header className="card event-detail-header event-detail-header--rail">{eventHeaderBody}</header>
          {enableMesas ? (
            <VecinoMesasPanel
              eventId={id}
              mesaCount={eventQuery.data?.mesaCount}
              canConfigure={canConfigureMesas}
              compact
              placement="toolbar"
            />
          ) : null}
        </section>
      ) : null}

      {tab === "Acreditar" && !dataOffloaded ? (
        <div className="workspace panels-layout two-cols accred-layout accred-console accred-console--fit">
          <div className="card panel results-panel accred-console__left">
            {debouncedSearch.length < 2 ? (
              <p style={{ color: "var(--on-surface-variant)", fontWeight: 600, margin: 0 }}>
                {enableReferentes
                  ? "Escribí al menos 2 caracteres para buscar un grupo o una persona."
                  : "Escribí al menos 2 caracteres para buscar personas en la base."}
              </p>
            ) : livePeopleQuery.isLoading || exactCuilQuery.isLoading || (enableReferentes && referentesQuery.isLoading) ? (
              <p className="page-state" style={{ padding: "1.25rem 0" }}>
                Buscando...
              </p>
            ) : livePeopleQuery.isError || exactCuilQuery.isError ? (
              <p className="message-error">No se pudo consultar la base en este momento. Reintentá.</p>
            ) : directoryMatch && isExactDocumentSearch && displayRows.length === 0 && referenteRows.length === 0 ? (
              <div>
                <p className="label-md field-label">
                  Resultados (directorio {isVecinosEvent ? "vecinos" : "GCBA"})
                </p>
                <p className="message-warning" style={{ marginTop: "0.5rem" }}>
                  Encontrado en el directorio {isVecinosEvent ? "de vecinos" : "GCBA"}, no en la base de este evento.
                  Ver detalle a la derecha.
                </p>
              </div>
            ) : (
              <>
                {enableReferentes && referenteRows.length > 0 ? (
                  <>
                    <p className="label-md field-label">Grupos ({referenteRows.length})</p>
                    <div className="live-results-grid live-results-grid--dark" style={{ marginBottom: "1rem" }}>
                      {referenteRows.map((row) => (
                        <button
                          key={row.id}
                          type="button"
                          className={`live-result-card${selectedReferenteId === row.id ? " live-result-card--active" : ""}`}
                          onClick={() => {
                            setSearchedOnce(true);
                            setSelected(null);
                            setReferenteSuccess(null);
                            setSelectedReferenteId(row.id);
                          }}
                        >
                          <p className="live-result-card__name">{row.name}</p>
                          <p className="live-result-card__meta">{row.email || "Sin mail"}</p>
                          <p className="live-result-card__meta">
                            {row.peopleCount} a cargo · {row.pendingCount} pendientes
                          </p>
                          <span className="status-pill status-pill--draft">Titular</span>
                        </button>
                      ))}
                    </div>
                  </>
                ) : null}
                <p className="label-md field-label">Personas ({displayRows.length})</p>
                <div className="live-results-grid live-results-grid--dark">
                  {displayRows.map((row) => (
                    <button
                      key={row.id}
                      type="button"
                      className={`live-result-card${selected?.id === row.id ? " live-result-card--active" : ""}`}
                      onClick={() => {
                        setSearchedOnce(true);
                        setSelectedReferenteId(null);
                        setSelectedDirectoryKey(null);
                        setSelected(row as EventPerson);
                        setLastSearchedCuil(row.person.cuilNormalized);
                      }}
                    >
                      <p className="live-result-card__name">{`${row.person.lastName}, ${row.person.firstName}`}</p>
                      {isVecinosEvent ? (
                        <>
                          <p className="live-result-card__meta">DNI {row.person.dni ?? "—"}</p>
                          {row.person.comuna ? (
                            <p className="live-result-card__meta">{row.person.comuna}</p>
                          ) : null}
                          {row.status === "accredited" ? (
                            <p className="live-result-card__meta">Mesa {vecinoMesaFromExtra(row.extraData)}</p>
                          ) : null}
                        </>
                      ) : (
                        <>
                          <p className="live-result-card__meta">{row.person.cuilNormalized}</p>
                          <p className="live-result-card__meta">{row.person.company ?? "Sin ministerio"}</p>
                          <p className="live-result-card__meta">{row.person.position ?? "Sin rol"}</p>
                        </>
                      )}
                      <span className={`status-pill status-pill--${row.status === "accredited" ? "active" : "draft"}`}>
                        {row.status === "accredited" ? "Acreditado" : "Pendiente"}
                      </span>
                    </button>
                  ))}
                </div>
              </>
            )}
            {!livePeopleQuery.isLoading &&
            !exactCuilQuery.isLoading &&
            !(enableReferentes && referentesQuery.isLoading) &&
            !livePeopleQuery.isError &&
            !exactCuilQuery.isError &&
            debouncedSearch.length >= 2 &&
            displayRows.length === 0 &&
            referenteRows.length === 0 &&
            !(directoryMatch && isExactDocumentSearch) ? (
              <div style={{ marginTop: "1rem" }}>
                <p className="message-warning">No hay coincidencias en la base para esta búsqueda.</p>
                {isAccreditationClosed ? (
                  <p className="message-warning" style={{ marginTop: "0.5rem" }}>
                    La acreditación de este evento está cerrada.
                  </p>
                ) : (
                  <RoleGuard roles={["SUPERADMIN", "ADMIN_EVENTO", "ACREDITADOR"]}>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      style={{ marginTop: "0.5rem" }}
                      onClick={() => {
                        setLastSearchedCuil(debouncedSearch.replace(/\D/g, ""));
                        setUiNotice(null);
                        setFueraDeBaseSuccess(null);
                        setAccreditMesa("");
                        setShowFueraDeBaseModal(true);
                      }}
                    >
                      Acreditar fuera de base
                    </button>
                  </RoleGuard>
                )}
              </div>
            ) : null}
            {debouncedSearch.length >= 2 && !isExactDocumentSearch && directoryNameMatches.length > 0 ? (
              <div style={{ marginTop: "1.25rem" }}>
                <p className="label-md field-label">
                  Fuera de base · directorio {isVecinosEvent ? "vecinos" : "GCBA"} ({directoryNameMatches.length})
                </p>
                <div className="live-results-grid live-results-grid--dark">
                  {directoryNameMatches.map((m) => {
                    const key = directoryMatchKey(m);
                    return (
                      <button
                        key={key}
                        type="button"
                        className={`live-result-card${selectedDirectoryKey === key ? " live-result-card--active" : ""}`}
                        onClick={() => {
                          setSearchedOnce(true);
                          setSelected(null);
                          setSelectedReferenteId(null);
                          setSelectedDirectoryKey(key);
                        }}
                      >
                        <p className="live-result-card__name">{`${m.directoryPerson.lastName}, ${m.directoryPerson.firstName}`}</p>
                        {m.directoryKind === "vecinos" ? (
                          <>
                            <p className="live-result-card__meta">DNI {m.directoryPerson.dni}</p>
                            {m.directoryPerson.comuna ? (
                              <p className="live-result-card__meta">{m.directoryPerson.comuna}</p>
                            ) : null}
                          </>
                        ) : (
                          <>
                            <p className="live-result-card__meta">{m.directoryPerson.cuilNormalized}</p>
                            <p className="live-result-card__meta">{m.directoryPerson.ministerio ?? "Sin ministerio"}</p>
                            <p className="live-result-card__meta">{m.directoryPerson.litPuesto ?? "Sin rol"}</p>
                          </>
                        )}
                        <span className="status-pill status-pill--draft">Fuera de base</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </div>
          <div className="card panel detail-panel accred-console__right">
            {referenteSuccess && selectedReferenteId ? (
              <ReferenteAccreditSuccessCard
                name={referenteSuccess.name}
                accreditedCount={referenteSuccess.accreditedCount}
              />
            ) : selectedReferenteId && enableReferentes ? (
              referenteGroupQuery.isLoading ? (
                <p className="page-state">Cargando grupo…</p>
              ) : referenteGroupQuery.isError || !referenteGroupQuery.data ? (
                <p className="message-error">No se pudo cargar el grupo.</p>
              ) : (
                <div className="accred-detail referente-group-card">
                  <p className="label-md field-label">Titular del grupo</p>
                  <h3 className="accred-detail__name" style={{ marginTop: 0 }}>
                    {referenteGroupQuery.data.name}
                  </h3>
                  <div className="accred-detail__rows">
                    <p>
                      <strong>Email</strong> {referenteGroupQuery.data.email || "—"}
                    </p>
                    <p>
                      <strong>DNI</strong> {referenteGroupQuery.data.phone || "—"}
                    </p>
                    <p>
                      <strong>Estado</strong>{" "}
                      {referenteGroupQuery.data.eventPerson?.status === "accredited"
                        ? "Acreditado"
                        : "Pendiente"}
                    </p>
                  </div>
                  <p className="label-md field-label" style={{ marginTop: "1rem" }}>
                    Personas a cargo ({referenteGroupQuery.data.people.length})
                  </p>
                  <p style={{ margin: "0 0 0.75rem", color: "var(--on-surface-variant)", fontSize: "0.9rem" }}>
                    Todas las pendientes vienen tildadas. Destildá a quien no esté con el titular.
                  </p>
                  <ul className="referente-people-list">
                    {referenteGroupQuery.data.people.map((person) => {
                      const accredited = person.status === "accredited";
                      const checked = accredited || referenteCheckedIds.has(person.id);
                      return (
                        <li key={person.id} className="referente-people-list__item">
                          <label>
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={accredited || isAccreditationClosed}
                              onChange={() => {
                                setReferenteCheckedIds((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(person.id)) next.delete(person.id);
                                  else next.add(person.id);
                                  return next;
                                });
                              }}
                            />
                            <span>
                              {person.person.lastName}, {person.person.firstName}
                              {person.person.dni ? ` · DNI ${person.person.dni}` : ""}
                            </span>
                            {accredited ? (
                              <span className="status-pill status-pill--active">Acreditado</span>
                            ) : null}
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                  <RoleGuard roles={["SUPERADMIN", "ADMIN_EVENTO", "ADMIN_VECINOS", "ACREDITADOR"]}>
                    {isAccreditationClosed ? (
                      <span className="status-pill" style={{ background: "var(--warning-container)" }}>
                        Acreditación cerrada
                      </span>
                    ) : (
                      <button
                        className="btn btn-danger"
                        type="button"
                        style={{ marginTop: "1rem" }}
                        disabled={accreditBulkMutation.isPending}
                        onClick={() => {
                          setAccreditMesa("");
                          setShowReferenteConfirm(true);
                        }}
                      >
                        <Icon name="verified" />
                        {accreditBulkMutation.isPending ? "Acreditando…" : "Acreditar seleccionadas"}
                      </button>
                    )}
                  </RoleGuard>
                  {accreditBulkMutation.isError ? (
                    <p className="message-error">No se pudo acreditar el grupo. Reintentá.</p>
                  ) : null}
                </div>
              )
            ) : directoryMatch && !selected ? (
              <div className="accred-detail">
                <div
                  className="message-warning"
                  style={{ background: "var(--warning-container)", padding: "0.75rem", borderRadius: 8, marginBottom: "1rem" }}
                >
                  <strong>ESTE USUARIO ES FUERA DE BASE DE ANOTADOS</strong>
                  <p style={{ margin: "0.35rem 0 0" }}>
                    {directoryMatch.directoryKind === "vecinos"
                      ? "Está en el directorio de vecinos pero no fue cargado en la base de este evento."
                      : "Está en el directorio GCBA pero no fue cargado en la base de este evento."}
                  </p>
                </div>
                <div className="accred-detail__head">
                  <h3 className="accred-detail__name">
                    {`${directoryMatch.directoryPerson.lastName}, ${directoryMatch.directoryPerson.firstName}`}
                  </h3>
                  <RoleGuard roles={["SUPERADMIN", "ADMIN_EVENTO", "ADMIN_VECINOS", "ACREDITADOR"]}>
                    {isAccreditationClosed ? (
                      <span className="status-pill" style={{ background: "var(--warning-container)" }}>
                        Acreditación cerrada
                      </span>
                    ) : (
                      <button
                        className="btn btn-danger"
                        type="button"
                        disabled={manualFromDirectoryMutation.isPending || !directoryManualPayload}
                        onClick={() => {
                          setAccreditMesa("");
                          setShowDirectoryFueraConfirm(true);
                        }}
                      >
                        <Icon name="verified" />
                        {manualFromDirectoryMutation.isPending ? "Procesando…" : "Acreditar fuera de base"}
                      </button>
                    )}
                  </RoleGuard>
                </div>
                <div className="accred-detail__rows">
                  {directoryMatch.directoryKind === "vecinos" ? (
                    <>
                      <p><strong>DNI</strong> {(directoryMatch.directoryPerson as VecinoDirectoryPersonDto).dni}</p>
                      <p><strong>Domicilio</strong> {(directoryMatch.directoryPerson as VecinoDirectoryPersonDto).address ?? "—"}</p>
                      <p><strong>Comuna</strong> {(directoryMatch.directoryPerson as VecinoDirectoryPersonDto).comuna ?? "—"}</p>
                      <p><strong>Teléfono</strong> {(directoryMatch.directoryPerson as VecinoDirectoryPersonDto).phone ?? "—"}</p>
                      <p><strong>Email</strong> {(directoryMatch.directoryPerson as VecinoDirectoryPersonDto).email ?? "—"}</p>
                    </>
                  ) : (
                    <>
                      <p><strong>CUIL</strong> {(directoryMatch.directoryPerson as DirectoryPersonDto).cuilNormalized}</p>
                      <p><strong>DNI</strong> {(directoryMatch.directoryPerson as DirectoryPersonDto).dni ?? "—"}</p>
                      <p><strong>Ministerio</strong> {(directoryMatch.directoryPerson as DirectoryPersonDto).ministerio ?? "—"}</p>
                      <p><strong>Puesto</strong> {(directoryMatch.directoryPerson as DirectoryPersonDto).litPuesto ?? "—"}</p>
                      <p><strong>Rep.</strong> {(directoryMatch.directoryPerson as DirectoryPersonDto).descRep ?? "—"}</p>
                      <p><strong>Email</strong> {(directoryMatch.directoryPerson as DirectoryPersonDto).email ?? "—"}</p>
                    </>
                  )}
                </div>
                {manualFromDirectoryMutation.isError ? (
                  <p className="message-error">No se pudo acreditar desde el directorio. Reintentá.</p>
                ) : null}
              </div>
            ) : selected ? (
              <div className="accred-detail">
                <div className="accred-detail__head">
                  <h3 className="accred-detail__name">{`${selected.person.lastName}, ${selected.person.firstName}`}</h3>
                  {selected?.status === "pending" ? (
                    isAccreditationClosed ? (
                      <span className="status-pill" style={{ background: "var(--warning-container)" }}>
                        Acreditación cerrada
                      </span>
                    ) : (
                      <button className="btn btn-danger" onClick={() => setShowConfirm(true)} type="button">
                        <Icon name="verified" />
                        Acreditar
                      </button>
                    )
                  ) : (
                    <span className="status-pill status-pill--active">Acreditado</span>
                  )}
                </div>
                <div className="accred-detail__rows">
                  {accreditationColumns.map((column) => (
                    <p key={`${column.field ?? "extra"}:${column.header}`}>
                      <strong>{column.header}</strong> {displayOrDash(accreditationColumnValue(selected, column))}
                    </p>
                  ))}
                </div>
              </div>
            ) : fueraDeBaseSuccess && !showFueraDeBaseModal ? (
              <FueraDeBaseSuccessCard person={fueraDeBaseSuccess} />
            ) : (
              <p style={{ color: "var(--on-surface-variant)", fontWeight: 600 }}>
                {debouncedSearch.length >= 2 && displayRows.length > 0 && !searchedOnce
                  ? "Seleccioná una persona desde la lista para ver su detalle."
                  : directoryMatch
                    ? "Persona del directorio GCBA — usá el botón para acreditar fuera de base."
                    : "Escribí y seleccioná una persona para ver su detalle."}
              </p>
            )}
            {accreditMutation.isError ? <p className="message-error">No se pudo acreditar. Reintentá en unos segundos.</p> : null}
          </div>
          <ConfirmDialog
            open={showConfirm}
            title="Confirmar acreditación"
            message={
              selected
                ? `¿Seguro que querés acreditar a ${selected.person.lastName}, ${selected.person.firstName}?`
                : "Esta acción acredita a la persona en el evento."
            }
            confirmLabel={accreditMutation.isPending ? "Acreditando…" : "Acreditar"}
            confirmDisabled={
              accreditMutation.isPending ||
              (mesasRequired &&
                (!accreditMesa || Number(accreditMesa) < 1 || Number(accreditMesa) > mesaCount))
            }
            onCancel={() => {
              setShowConfirm(false);
              setAccreditMesa("");
            }}
            onConfirm={() => {
              if (accreditMutation.isPending) return;
              if (mesasRequired && !accreditMesa) return;
              accreditMutation.mutate(mesasRequired ? Number(accreditMesa) : undefined);
            }}
          >
            {mesasRequired ? (
              <MesaSelect
                id="accredit-mesa"
                mesaCount={mesaCount}
                value={accreditMesa}
                onChange={setAccreditMesa}
                mesaStats={mesaStatsRows}
                showCountsSummary
                prominent
              />
            ) : null}
          </ConfirmDialog>
          <ConfirmDialog
            open={showReferenteConfirm}
            title="Acreditar grupo"
            message={
              referenteGroupQuery.data
                ? `Se acredita a ${referenteGroupQuery.data.name} y a las personas tildadas a cargo.`
                : "Se acredita al titular y a las personas seleccionadas."
            }
            confirmLabel={
              accreditBulkMutation.isPending
                ? "Acreditando…"
                : mesasRequired && !accreditMesa
                  ? "Elegí una mesa para continuar"
                  : "Acreditar seleccionadas"
            }
            confirmDisabled={
              accreditBulkMutation.isPending ||
              (mesasRequired &&
                (!accreditMesa || Number(accreditMesa) < 1 || Number(accreditMesa) > mesaCount))
            }
            onCancel={() => {
              setShowReferenteConfirm(false);
              setAccreditMesa("");
            }}
            onConfirm={() => {
              const group = referenteGroupQuery.data;
              if (!group || accreditBulkMutation.isPending) return;
              if (mesasRequired && !accreditMesa) return;
              const ids = [
                ...(group.eventPerson?.status === "pending" ? [group.eventPerson.id] : []),
                ...group.people
                  .filter((p) => p.status === "pending" && referenteCheckedIds.has(p.id))
                  .map((p) => p.id)
              ];
              if (ids.length === 0) {
                setShowReferenteConfirm(false);
                return;
              }
              accreditBulkMutation.mutate({
                eventPersonIds: ids,
                mesa: mesasRequired ? Number(accreditMesa) : undefined
              });
            }}
          >
            {mesasRequired ? (
              <MesaSelect
                id="referente-accredit-mesa"
                mesaCount={mesaCount}
                value={accreditMesa}
                onChange={setAccreditMesa}
                mesaStats={mesaStatsRows}
                showCountsSummary
                prominent
              />
            ) : null}
          </ConfirmDialog>
          <ConfirmDialog
            open={showDirectoryFueraConfirm}
            title="Acreditar fuera de base"
            message={
              directoryMatch
                ? `¿Seguro que querés acreditar fuera de base a ${directoryMatch.directoryPerson.lastName}, ${directoryMatch.directoryPerson.firstName}?`
                : "Esta acción registra y acredita a la persona fuera de base."
            }
            confirmLabel={
              manualFromDirectoryMutation.isPending
                ? "Procesando…"
                : mesasRequired && !accreditMesa
                  ? "Elegí una mesa para continuar"
                  : "Acreditar fuera de base"
            }
            confirmDisabled={
              manualFromDirectoryMutation.isPending ||
              !directoryManualPayload ||
              (mesasRequired &&
                (!accreditMesa || Number(accreditMesa) < 1 || Number(accreditMesa) > mesaCount))
            }
            onCancel={() => {
              setShowDirectoryFueraConfirm(false);
              setAccreditMesa("");
            }}
            onConfirm={() => {
              if (manualFromDirectoryMutation.isPending || !directoryManualPayload) return;
              if (mesasRequired && !accreditMesa) return;
              manualFromDirectoryMutation.mutate({
                ...directoryManualPayload,
                mesa: mesasRequired ? Number(accreditMesa) : undefined
              });
            }}
          >
            {mesasRequired ? (
              <MesaSelect
                id="directory-accredit-mesa"
                mesaCount={mesaCount}
                value={accreditMesa}
                onChange={setAccreditMesa}
                mesaStats={mesaStatsRows}
                showCountsSummary
                prominent
              />
            ) : null}
          </ConfirmDialog>
          {showFueraDeBaseModal ? (
            <div className="modal-backdrop">
              <div className="modal card" style={{ width: "min(720px, 95vw)", maxHeight: "90vh", overflow: "auto" }}>
                <h3 style={{ marginTop: 0 }}>Acreditar fuera de base</h3>
                <p style={{ color: "var(--on-surface-variant)" }}>
                  Registrá la persona manualmente y se acredita en este evento.
                </p>
                {mesasRequired && !fueraDeBaseSuccess ? (
                  <MesaSelect
                    id="fuera-base-mesa"
                    mesaCount={mesaCount}
                    value={accreditMesa}
                    onChange={setAccreditMesa}
                    mesaStats={mesaStatsRows}
                    showCountsSummary
                    prominent
                  />
                ) : null}
                <ManualPersonForm
                  initialCuilRaw={lastSearchedCuil}
                  submitLabel={
                    fueraDeBaseSuccess
                      ? "Ya acreditado"
                      : manualAndAccreditMutation.isPending
                        ? "Procesando..."
                        : mesasRequired && !accreditMesa
                          ? "Elegí una mesa para continuar"
                          : "Registrar y acreditar"
                  }
                  submitDisabled={
                    Boolean(fueraDeBaseSuccess) ||
                    manualAndAccreditMutation.isPending ||
                    (mesasRequired && !accreditMesa)
                  }
                  submitDisabledHint={
                    fueraDeBaseSuccess
                      ? undefined
                      : mesasRequired && !accreditMesa
                        ? "La mesa es obligatoria para registrar y acreditar fuera de base."
                        : undefined
                  }
                  onSubmit={(values) =>
                    manualAndAccreditMutation.mutate({
                      values: values as unknown as Record<string, unknown>,
                      mesa: mesasRequired ? Number(accreditMesa) : undefined
                    })
                  }
                />
                {manualAndAccreditMutation.isError ? (
                  <p className="message-error">No se pudo registrar/acreditar fuera de base. Reintentá.</p>
                ) : null}
                {fueraDeBaseSuccess ? <FueraDeBaseSuccessCard person={fueraDeBaseSuccess} /> : null}
                <div className="row gap" style={{ justifyContent: "flex-end", marginTop: "0.75rem" }}>
                  <button
                    type="button"
                    className={fueraDeBaseSuccess ? "btn btn-primary" : "btn btn-secondary"}
                    onClick={() => {
                      setShowFueraDeBaseModal(false);
                      setAccreditMesa("");
                      setLastSearchedCuil("");
                      setUiNotice(null);
                      manualAndAccreditMutation.reset();
                    }}
                  >
                    {fueraDeBaseSuccess ? "Listo" : "Cerrar"}
                  </button>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {tab === "Personas" && !dataOffloaded ? (
        <div>
          <div
              className="card"
              style={{
                marginBottom: "1rem",
                display: "flex",
                flexWrap: "wrap",
                gap: "1rem",
                justifyContent: "space-between",
                alignItems: "flex-start"
              }}
            >
              <div>
                <h3 className="display-sm" style={{ fontSize: "1.2rem", margin: "0 0 0.35rem" }}>
                  Gestión de la base del evento
                </h3>
                <p style={{ margin: 0, color: "var(--on-surface-variant)", fontSize: "0.9rem" }}>
                  Total en nómina: <strong>{peopleQuery.data?.total ?? "…"}</strong>. Quitar una persona la saca del
                  evento (pendiente o acreditada).
                </p>
              </div>
              <div className="row gap" style={{ flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={async () => {
                    try {
                      await downloadPeopleBaseXlsx(id, { importedOnly: true });
                    } catch {
                      alert("No se pudo descargar. Reintentá o revisá tu sesión.");
                    }
                  }}
                >
                  <Icon name="download" />
                  Exportar base XLSX
                </button>
                {canManageEvent ? (
                  <>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      style={{ color: "var(--error)" }}
                      onClick={() => setBulkDeleteScope("accredited")}
                    >
                      <Icon name="undo" />
                      Deshacer todas las acreditaciones
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      style={{ color: "var(--error)" }}
                      onClick={() => setBulkDeleteScope("all")}
                    >
                      <Icon name="delete_forever" />
                      Vaciar toda la base
                    </button>
                  </>
                ) : null}
              </div>
            </div>
          <DataTable
            rows={peopleRows}
            columns={[
              { key: "cuil", header: documentColumnLabel(eventKind), render: (row) => displayPersonDocument(row.person, eventKind) },
              { key: "apellido", header: "Apellido", render: (row) => row.person.lastName },
              { key: "nombre", header: "Nombre", render: (row) => row.person.firstName },
              { key: "estado", header: "Estado", render: (row) => row.status },
              { key: "origen", header: "Origen", render: (row) => row.source },
              ...(canManageEvent
                ? [
                    {
                      key: "acciones",
                      header: "",
                      render: (row: (typeof peopleRows)[number]) => (
                        <button
                          type="button"
                          className="btn btn-secondary"
                          style={{ padding: "0.35rem 0.65rem", color: "var(--error)" }}
                          title="Quitar del evento"
                          onClick={() =>
                            setDeletePersonTarget({
                              id: row.id,
                              label: `${row.person.lastName}, ${row.person.firstName} (${displayPersonDocument(row.person, eventKind)})`
                            })
                          }
                        >
                          <Icon name="delete" />
                        </button>
                      )
                    }
                  ]
                : [])
            ]}
          />
        </div>
      ) : null}

      {tab === "Grupos" && enableReferentes && !dataOffloaded ? (
        <div>
          <div
            className="card"
            style={{
              marginBottom: "1rem",
              display: "flex",
              flexWrap: "wrap",
              gap: "1rem",
              justifyContent: "space-between",
              alignItems: "flex-start"
            }}
          >
            <div>
              <h3 className="display-sm" style={{ fontSize: "1.2rem", margin: "0 0 0.35rem" }}>
                Grupos del evento
              </h3>
              <p style={{ margin: 0, color: "var(--on-surface-variant)", fontSize: "0.9rem" }}>
                Titulares y personas a cargo. En Personas no aparecen los titulares porque se agrupan acá.
                Total: <strong>{gruposListQuery.data?.total ?? "…"}</strong>
                {gruposFilter.trim() ? ` · filtrados: ${filteredGruposRows.length}` : ""}.
              </p>
            </div>
            <input
              className="input input--boxed"
              style={{ minWidth: "16rem" }}
              placeholder="Filtrar por titular, mail o DNI"
              value={gruposFilter}
              onChange={(e) => setGruposFilter(e.target.value)}
            />
          </div>

          {gruposListQuery.isLoading ? (
            <p className="page-state">Cargando grupos…</p>
          ) : gruposListQuery.isError ? (
            <p className="message-error">No se pudieron cargar los grupos.</p>
          ) : filteredGruposRows.length === 0 ? (
            <p className="page-state">No hay grupos cargados todavía. Importá un Excel con Titular del grupo.</p>
          ) : (
            <DataTable
              rows={filteredGruposRows}
              columns={[
                {
                  key: "titular",
                  header: "Titular",
                  render: (row) => (
                    <button
                      type="button"
                      className="btn btn-secondary"
                      style={{ padding: "0.25rem 0.5rem", fontWeight: 700 }}
                      onClick={() =>
                        setSelectedReferenteId((prev) => (prev === row.id ? null : row.id))
                      }
                    >
                      {row.name}
                    </button>
                  )
                },
                {
                  key: "email",
                  header: "Email",
                  render: (row) => row.email || "—"
                },
                {
                  key: "dni",
                  header: "DNI",
                  render: (row) => row.phone || "—"
                },
                {
                  key: "aCargo",
                  header: "A cargo",
                  render: (row) => row.peopleCount
                },
                {
                  key: "pendientes",
                  header: "Pendientes",
                  render: (row) => row.pendingCount
                },
                {
                  key: "acreditados",
                  header: "Acreditados",
                  render: (row) => row.accreditedCount
                },
                {
                  key: "estado",
                  header: "Estado titular",
                  render: (row) =>
                    row.eventPersonStatus === "accredited"
                      ? "Acreditado"
                      : row.eventPersonStatus === "pending"
                        ? "Pendiente"
                        : "—"
                }
              ]}
            />
          )}

          {selectedReferenteId && tab === "Grupos" ? (
            <div className="card" style={{ marginTop: "1rem" }}>
              {referenteGroupQuery.isLoading ? (
                <p className="page-state">Cargando detalle…</p>
              ) : referenteGroupQuery.isError || !referenteGroupQuery.data ? (
                <p className="message-error">No se pudo cargar el detalle del grupo.</p>
              ) : (
                <>
                  <div
                    style={{
                      display: "flex",
                      flexWrap: "wrap",
                      justifyContent: "space-between",
                      gap: "0.75rem",
                      alignItems: "flex-start"
                    }}
                  >
                    <div>
                      <p className="label-md field-label" style={{ marginTop: 0 }}>
                        Detalle del grupo
                      </p>
                      <h3 style={{ margin: "0 0 0.35rem" }}>{referenteGroupQuery.data.name}</h3>
                      <p style={{ margin: 0, color: "var(--on-surface-variant)", fontSize: "0.9rem" }}>
                        {referenteGroupQuery.data.email || "Sin mail"}
                        {referenteGroupQuery.data.phone ? ` · DNI ${referenteGroupQuery.data.phone}` : ""}
                        {" · "}
                        Titular:{" "}
                        {referenteGroupQuery.data.eventPerson?.status === "accredited"
                          ? "Acreditado"
                          : "Pendiente"}
                      </p>
                    </div>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => setSelectedReferenteId(null)}
                    >
                      Cerrar
                    </button>
                  </div>
                  <p className="label-md field-label" style={{ marginTop: "1rem" }}>
                    Personas a cargo ({referenteGroupQuery.data.people.length})
                  </p>
                  {referenteGroupQuery.data.people.length === 0 ? (
                    <p style={{ margin: 0, color: "var(--on-surface-variant)" }}>Sin personas a cargo.</p>
                  ) : (
                    <ul className="referente-people-list">
                      {referenteGroupQuery.data.people.map((person) => (
                        <li key={person.id} className="referente-people-list__item">
                          <span>
                            {person.person.lastName}, {person.person.firstName}
                            {person.person.dni ? ` · DNI ${person.person.dni}` : ""}
                          </span>
                          <span className="status-pill status-pill--draft">
                            {person.status === "accredited" ? "Acreditado" : "Pendiente"}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              )}
            </div>
          ) : null}
        </div>
      ) : null}

      {tab === "Acreditados" && !dataOffloaded ? (
        <div>
          <div className="card" style={{ display: "flex", flexWrap: "wrap", gap: "1rem", justifyContent: "space-between", alignItems: "flex-start" }}>
            <div>
              <h3 className="display-sm" style={{ fontSize: "1.35rem", margin: "0 0 0.35rem" }}>
                Acreditados desde la base importada
              </h3>
              <p style={{ margin: 0, color: "var(--on-surface-variant)", fontSize: "0.9375rem" }}>
                Personas que estaban en la base del evento y ya figuran acreditadas. Los cargados manualmente (fuera de
                base) están en la pestaña homónima.
              </p>
              <p style={{ margin: "0.75rem 0 0", fontWeight: 800, color: "var(--primary-container)" }}>
                Total en esta lista: {accreditedImportedQuery.data?.total ?? "…"}
              </p>
            </div>
            <div className="row gap" style={{ flexWrap: "wrap" }}>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={async () => {
                  try {
                    await downloadAccreditedXlsx(id, "all");
                  } catch {
                    alert("No se pudo descargar. Reintentá o revisá tu sesión.");
                  }
                }}
              >
                <Icon name="download" />
                XLSX todos
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={async () => {
                  try {
                    await downloadAccreditedXlsx(id, "imported");
                  } catch {
                    alert("No se pudo descargar. Reintentá o revisá tu sesión.");
                  }
                }}
              >
                <Icon name="download" />
                XLSX desde base
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={async () => {
                  try {
                    await downloadEventTwoSheetsXlsx(id);
                  } catch {
                    alert("No se pudo descargar. Reintentá o revisá tu sesión.");
                  }
                }}
              >
                <Icon name="table_view" />
                Exportar XLSX (2 hojas)
              </button>
              {canManageEvent ? (
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ color: "var(--error)" }}
                  onClick={() => setBulkDeleteScope("accredited_imported")}
                >
                  <Icon name="undo" />
                  Deshacer acreditaciones de esta lista
                </button>
              ) : null}
            </div>
          </div>
          {accreditedImportedQuery.isLoading ? (
            <p className="page-state">Cargando acreditados…</p>
          ) : (
            <DataTable
              rows={accreditedImportedQuery.data?.rows ?? []}
              columns={[
                { key: "cuil", header: documentColumnLabel(eventKind), render: (row) => displayPersonDocument(row.person, eventKind) },
                { key: "apellido", header: "Apellido", render: (row) => row.person.lastName },
                { key: "nombre", header: "Nombre", render: (row) => row.person.firstName },
                {
                  key: "fecha",
                  header: "Acreditado",
                  render: (row) =>
                    row.accreditedAt ? new Date(row.accreditedAt).toLocaleString("es-AR") : "—"
                },
                {
                  key: "por",
                  header: "Por",
                  render: (row) => row.accreditedByUser?.name ?? "—"
                },
                {
                  key: "acciones",
                  header: "",
                  render: (row) => (
                    <RoleGuard roles={["SUPERADMIN", "ADMIN_EVENTO", "ADMIN_VECINOS", "ACREDITADOR"]}>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        style={{ padding: "0.35rem 0.65rem" }}
                        title="Deshacer acreditación"
                        onClick={() =>
                          setUnaccreditPersonTarget({
                            id: row.id,
                            label: `${row.person.lastName}, ${row.person.firstName} (${displayPersonDocument(row.person, eventKind)})`
                          })
                        }
                      >
                        <Icon name="undo" />
                      </button>
                    </RoleGuard>
                  )
                }
              ]}
            />
          )}
        </div>
      ) : null}

      {tab === "Fuera de base" && !dataOffloaded ? (
        <div>
          <div className="card" style={{ display: "flex", flexWrap: "wrap", gap: "1rem", justifyContent: "space-between", alignItems: "flex-start" }}>
            <div>
              <h3 className="display-sm" style={{ fontSize: "1.35rem", margin: "0 0 0.35rem" }}>
                Acreditados fuera de base
              </h3>
              <p style={{ margin: 0, color: "var(--on-surface-variant)", fontSize: "0.9375rem" }}>
                Altas manuales en terminal que ya fueron acreditadas (no provienen de la planilla importada).
              </p>
              <p style={{ margin: "0.75rem 0 0", fontWeight: 800, color: "var(--primary-container)" }}>
                Total fuera de base: {accreditedManualQuery.data?.total ?? "…"}
              </p>
            </div>
            <div className="row gap" style={{ flexWrap: "wrap" }}>
              <RoleGuard roles={["SUPERADMIN", "ADMIN_EVENTO", "ACREDITADOR"]}>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => {
                    setShowFueraManualForm((v) => !v);
                    setFueraManualMesa("");
                    fueraTabManualAndAccreditMutation.reset();
                  }}
                >
                  <Icon name="person_add" />
                  {showFueraManualForm ? "Ocultar formulario de alta" : "Registrar nuevo fuera de base"}
                </button>
              </RoleGuard>
              <button
                type="button"
                className="btn btn-primary"
                onClick={async () => {
                  try {
                    await downloadAccreditedXlsx(id, "manual");
                  } catch {
                    alert("No se pudo descargar. Reintentá o revisá tu sesión.");
                  }
                }}
              >
                <Icon name="download" />
                XLSX fuera de base
              </button>
            </div>
          </div>
          <RoleGuard roles={["SUPERADMIN", "ADMIN_EVENTO", "ACREDITADOR"]}>
            {showFueraManualForm ? (
              <div style={{ marginBottom: "1.5rem" }}>
                <ManualPersonForm
                  mesaSection={
                    mesasRequired ? (
                      <MesaSelect
                        id="fuera-tab-manual-mesa"
                        mesaCount={mesaCount}
                        value={fueraManualMesa}
                        onChange={setFueraManualMesa}
                        mesaStats={mesaStatsRows}
                        showCountsSummary={false}
                        prominent
                      />
                    ) : enableMesas ? (
                      <p className="message-warning" style={{ margin: 0 }}>
                        Mesas habilitadas, pero falta la cantidad. Configurala en la pestaña Acreditar (panel de mesas) o
                        en Configuración.
                      </p>
                    ) : (
                      <p className="message-warning" style={{ margin: 0 }}>
                        Este evento no tiene modalidad de mesas activa. Activala en Configuración («¿Necesitás mesas?»)
                        para poder asignar mesa al registrar fuera de base.
                      </p>
                    )
                  }
                  submitLabel={
                    fueraTabManualAndAccreditMutation.isPending
                      ? "Procesando…"
                      : mesasRequired && !fueraManualMesa
                        ? "Elegí una mesa para continuar"
                        : mesasRequired
                          ? "Registrar, acreditar y asignar mesa"
                          : "Crear persona manual"
                  }
                  submitDisabled={
                    fueraTabManualAndAccreditMutation.isPending ||
                    (mesasRequired && !fueraManualMesa)
                  }
                  submitDisabledHint={
                    mesasRequired && !fueraManualMesa
                      ? "La mesa es obligatoria para registrar fuera de base."
                      : undefined
                  }
                  onSubmit={(values) => {
                    if (mesasRequired && !fueraManualMesa) return;
                    fueraTabManualAndAccreditMutation.mutate({
                      values: values as unknown as Record<string, unknown>,
                      mesa: mesasRequired ? Number(fueraManualMesa) : undefined
                    });
                  }}
                />
                {fueraTabManualAndAccreditMutation.isError ? (
                  <p className="message-error">No se pudo registrar/acreditar la persona fuera de base.</p>
                ) : null}
              </div>
            ) : null}
          </RoleGuard>
          {accreditedManualQuery.isLoading ? (
            <p className="page-state">Cargando…</p>
          ) : (
            <DataTable
              rows={accreditedManualQuery.data?.rows ?? []}
              columns={[
                { key: "cuil", header: documentColumnLabel(eventKind), render: (row) => displayPersonDocument(row.person, eventKind) },
                { key: "apellido", header: "Apellido", render: (row) => row.person.lastName },
                { key: "nombre", header: "Nombre", render: (row) => row.person.firstName },
                ...(mesasRequired
                  ? [
                      {
                        key: "mesa",
                        header: "Mesa",
                        render: (row: AccreditedRow) => vecinoMesaFromExtra(row.extraData)
                      }
                    ]
                  : []),
                {
                  key: "fecha",
                  header: "Acreditado",
                  render: (row) =>
                    row.accreditedAt ? new Date(row.accreditedAt).toLocaleString("es-AR") : "—"
                },
                {
                  key: "por",
                  header: "Por",
                  render: (row) => row.accreditedByUser?.name ?? "—"
                },
                {
                  key: "acciones",
                  header: "",
                  render: (row) => (
                    <RoleGuard roles={["SUPERADMIN", "ADMIN_EVENTO", "ADMIN_VECINOS", "ACREDITADOR"]}>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        style={{ padding: "0.35rem 0.65rem" }}
                        title="Deshacer acreditación"
                        onClick={() =>
                          setUnaccreditPersonTarget({
                            id: row.id,
                            label: `${row.person.lastName}, ${row.person.firstName} (${displayPersonDocument(row.person, eventKind)})`
                          })
                        }
                      >
                        <Icon name="undo" />
                      </button>
                    </RoleGuard>
                  )
                }
              ]}
            />
          )}
        </div>
      ) : null}

      {tab === "Descargas" && !dataOffloaded ? (
        <div className="downloads-panel">
          <div className="card">
            <div style={{ display: "flex", flexWrap: "wrap", gap: "1rem", justifyContent: "space-between", alignItems: "flex-start" }}>
              <div>
                <h3 className="display-sm" style={{ fontSize: "1.35rem", margin: "0 0 0.35rem" }}>
                  Panel de descargas
                </h3>
                <p style={{ margin: 0, color: "var(--on-surface-variant)", fontSize: "0.9375rem", maxWidth: "60ch" }}>
                  {isVecinosEvent
                    ? "Exportá personas separadas por comuna o por mesa. Cada archivo trae una hoja por grupo más una hoja Resumen con los totales."
                    : "Exportá personas separadas por ministerio o por ROL. Cada archivo trae una hoja por grupo más una hoja Resumen con los totales."}
                </p>
              </div>
              <div className="seg-control" role="group" aria-label="Alcance de la descarga">
                <button
                  type="button"
                  className={`seg-control__btn ${downloadScope === "accredited" ? "active" : ""}`}
                  onClick={() => setDownloadScope("accredited")}
                >
                  Solo acreditados
                </button>
                <button
                  type="button"
                  className={`seg-control__btn ${downloadScope === "all" ? "active" : ""}`}
                  onClick={() => setDownloadScope("all")}
                >
                  Todas las personas
                </button>
              </div>
            </div>
          </div>

          <div className="downloads-grid">
            {(isVecinosEvent
              ? [
                  { by: "comuna" as const, title: "Por comuna", icon: "location_city", query: comunaBreakdownQuery },
                  { by: "mesa" as const, title: "Por mesa", icon: "table_restaurant", query: mesaBreakdownQuery }
                ]
              : [
                  { by: "ministerio" as const, title: "Por ministerio", icon: "apartment", query: ministerioBreakdownQuery },
                  { by: "rol" as const, title: "Por ROL", icon: "badge", query: rolBreakdownQuery }
                ]
            ).map(({ by, title, icon, query }) => {
              const groups = query.data?.groups ?? [];
              const topGroups = groups.slice(0, 8);
              const busyKey = `${by}-${downloadScope}`;
              return (
                <div key={by} className="card download-card">
                  <div className="row gap" style={{ alignItems: "center", marginBottom: "0.5rem" }}>
                    <Icon name={icon} />
                    <h4 style={{ margin: 0, fontSize: "1.1rem" }}>{title}</h4>
                  </div>
                  <p style={{ margin: "0 0 0.75rem", color: "var(--on-surface-variant)", fontSize: "0.875rem" }}>
                    {query.isLoading
                      ? "Calculando grupos…"
                      : `${groups.length} grupo(s) · ${query.data?.total ?? 0} persona(s)`}
                  </p>
                  {topGroups.length > 0 ? (
                    <ul className="download-breakdown">
                      {topGroups.map((g) => (
                        <li key={g.key}>
                          <span className="download-breakdown__name" title={g.key}>{g.key}</span>
                          <span className="download-breakdown__count">{g.count}</span>
                        </li>
                      ))}
                      {groups.length > topGroups.length ? (
                        <li className="download-breakdown__more">
                          + {groups.length - topGroups.length} grupo(s) más en el archivo
                        </li>
                      ) : null}
                    </ul>
                  ) : (
                    <p style={{ color: "var(--on-surface-variant)", fontSize: "0.875rem" }}>
                      {query.isLoading ? "" : "Sin datos para este alcance."}
                    </p>
                  )}
                  <button
                    type="button"
                    className="btn btn-primary"
                    style={{ marginTop: "0.75rem" }}
                    disabled={downloadBusy === busyKey || groups.length === 0}
                    onClick={async () => {
                      setDownloadBusy(busyKey);
                      try {
                        await downloadGroupedXlsx(id, by, downloadScope);
                      } catch {
                        alert("No se pudo descargar. Reintentá o revisá tu sesión.");
                      } finally {
                        setDownloadBusy(null);
                      }
                    }}
                  >
                    <Icon name="download" />
                    {downloadBusy === busyKey ? "Generando…" : "Descargar XLSX"}
                  </button>
                </div>
              );
            })}

            <div className="card download-card download-card--muted">
              <div className="row gap" style={{ alignItems: "center", marginBottom: "0.5rem" }}>
                <Icon name="cake" />
                <h4 style={{ margin: 0, fontSize: "1.1rem" }}>Por rango etario</h4>
              </div>
              <p style={{ margin: 0, color: "var(--on-surface-variant)", fontSize: "0.875rem" }}>
                Todavía no disponible: hoy no guardamos fecha de nacimiento ni edad de las personas, así que no se
                puede agrupar por rango etario. Si la planilla de importación incluye una columna de fecha de
                nacimiento, podemos sumarlo.
              </p>
            </div>
          </div>

          <div className="card">
            <h4 style={{ margin: "0 0 0.75rem", fontSize: "1.05rem" }}>Otras exportaciones</h4>
            <div className="row gap" style={{ flexWrap: "wrap" }}>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={async () => {
                  try {
                    await downloadAccreditedXlsx(id, "all");
                  } catch {
                    alert("No se pudo descargar. Reintentá o revisá tu sesión.");
                  }
                }}
              >
                <Icon name="download" />
                Acreditados (todos)
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={async () => {
                  try {
                    await downloadEventTwoSheetsXlsx(id);
                  } catch {
                    alert("No se pudo descargar. Reintentá o revisá tu sesión.");
                  }
                }}
              >
                <Icon name="table_view" />
                Acreditados + fuera de base (2 hojas)
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={async () => {
                  try {
                    await downloadPeopleBaseXlsx(id, { importedOnly: true });
                  } catch {
                    alert("No se pudo descargar. Reintentá o revisá tu sesión.");
                  }
                }}
              >
                <Icon name="download" />
                Base importada
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {tab === "Importar XLSX" && !dataOffloaded ? (
        <RoleGuard roles={["SUPERADMIN", "ADMIN_EVENTO", "ADMIN_VECINOS"]} fallback={<p className="message-warning">Sin permisos para importar.</p>}>
          <ImportWizard
            eventId={id}
            eventKind={eventKind}
            enableReferentes={Boolean(eventQuery.data?.enableReferentes)}
            savedColumns={savedAccreditationColumns}
          />
        </RoleGuard>
      ) : null}

      {tab === "Actividad" && !dataOffloaded ? <ActivityTimeline items={activityQuery.data ?? []} /> : null}

      {tab === "Dashboard" ? (
        <div>
          <p className="dashboard-charts-intro">
            Visualización del estado del evento, el origen de los registros y la actividad en el tiempo.
          </p>
          {statsQuery.isLoading ? (
            <p className="page-state">Cargando gráficos…</p>
          ) : statsQuery.isError ? (
            <p className="message-error">No se pudieron cargar los datos del dashboard. Reintentá.</p>
          ) : (
            <div className="dashboard-charts-grid">
              <section className="card dashboard-chart-card">
                <h3 className="display-sm" style={{ fontSize: "1.2rem", marginTop: 0 }}>
                  Estado de acreditación
                </h3>
                <p style={{ margin: "0.25rem 0 0", fontSize: "0.85rem", color: "var(--on-surface-variant)" }}>
                  Total de personas acreditadas frente a pendientes.
                </p>
                <div className="dashboard-chart-body">
                  <ResponsiveContainer width="100%" height={260}>
                    <BarChart data={statusBarData} margin={{ top: 16, right: 16, left: 0, bottom: 8 }}>
                      <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.08)" />
                      <XAxis dataKey="estado" tick={{ fill: "var(--on-surface-variant)", fontSize: 12 }} />
                      <YAxis tick={{ fill: "var(--on-surface-variant)", fontSize: 12 }} allowDecimals={false} />
                      <Tooltip
                        contentStyle={{
                          background: "var(--surface-container-high)",
                          border: "1px solid rgba(255,255,255,0.12)",
                          borderRadius: 8
                        }}
                      />
                      <Bar dataKey="cantidad" name="Personas" radius={[6, 6, 0, 0]}>
                        {statusBarData.map((_, i) => (
                          <Cell key={i} fill={CHART_COLORS[i % CHART_COLORS.length]} />
                        ))}
                      </Bar>
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </section>

              <section className="card dashboard-chart-card">
                <h3 className="display-sm" style={{ fontSize: "1.2rem", marginTop: 0 }}>
                  Registros por origen
                </h3>
                <p style={{ margin: "0.25rem 0 0", fontSize: "0.85rem", color: "var(--on-surface-variant)" }}>
                  Cuántas filas vienen de la planilla importada y cuántas son altas manuales.
                </p>
                <div className="dashboard-chart-body">
                  {originVolumeData.length === 0 ? (
                    <p className="page-state" style={{ padding: "2rem 0" }}>
                      Todavía no hay personas cargadas en el evento.
                    </p>
                  ) : (
                    <ResponsiveContainer width="100%" height={260}>
                      <PieChart>
                        <Pie
                          data={originVolumeData}
                          dataKey="value"
                          nameKey="name"
                          cx="50%"
                          cy="50%"
                          innerRadius={52}
                          outerRadius={88}
                          paddingAngle={2}
                        >
                          {originVolumeData.map((_, i) => (
                            <Cell key={i} fill={CHART_COLORS[i % CHART_COLORS.length]} />
                          ))}
                        </Pie>
                        <Tooltip
                          contentStyle={{
                            background: "var(--surface-container-high)",
                            border: "1px solid rgba(255,255,255,0.12)",
                            borderRadius: 8
                          }}
                        />
                        <Legend wrapperStyle={{ fontSize: "0.85rem" }} />
                      </PieChart>
                    </ResponsiveContainer>
                  )}
                </div>
              </section>

              <section className="card dashboard-chart-card">
                <h3 className="display-sm" style={{ fontSize: "1.2rem", marginTop: 0 }}>
                  Acreditados por origen
                </h3>
                <p style={{ margin: "0.25rem 0 0", fontSize: "0.85rem", color: "var(--on-surface-variant)" }}>
                  De las personas ya acreditadas, cuántas venían de base y cuántas se dieron de alta manual.
                </p>
                <div className="dashboard-chart-body">
                  {accreditedByOriginData.length === 0 ? (
                    <p className="page-state" style={{ padding: "2rem 0" }}>
                      Aún no hay acreditaciones registradas.
                    </p>
                  ) : (
                    <ResponsiveContainer width="100%" height={260}>
                      <PieChart>
                        <Pie
                          data={accreditedByOriginData}
                          dataKey="value"
                          nameKey="name"
                          cx="50%"
                          cy="50%"
                          innerRadius={52}
                          outerRadius={88}
                          paddingAngle={2}
                        >
                          {accreditedByOriginData.map((_, i) => (
                            <Cell key={i} fill={CHART_COLORS[(i + 1) % CHART_COLORS.length]} />
                          ))}
                        </Pie>
                        <Tooltip
                          contentStyle={{
                            background: "var(--surface-container-high)",
                            border: "1px solid rgba(255,255,255,0.12)",
                            borderRadius: 8
                          }}
                        />
                        <Legend wrapperStyle={{ fontSize: "0.85rem" }} />
                      </PieChart>
                    </ResponsiveContainer>
                  )}
                </div>
              </section>

              <section className="card dashboard-chart-card dashboard-chart-card--wide">
                <h3 className="display-sm" style={{ fontSize: "1.2rem", marginTop: 0 }}>
                  Acreditaciones en el tiempo
                </h3>
                <p style={{ margin: "0.25rem 0 0", fontSize: "0.85rem", color: "var(--on-surface-variant)" }}>
                  Cantidad de acreditaciones cada 15 minutos · horario Argentina.
                </p>
                <div className="dashboard-chart-body">
                  {timelineQuery.isLoading ? (
                    <p className="page-state" style={{ padding: "2rem 0" }}>
                      Cargando serie temporal…
                    </p>
                  ) : (timelineQuery.data ?? []).length === 0 ? (
                    <p className="page-state" style={{ padding: "2rem 0" }}>
                      No hay acreditaciones con hora registrada para graficar.
                    </p>
                  ) : (
                    <ResponsiveContainer width="100%" height={280}>
                      <LineChart data={timelineQuery.data ?? []} margin={{ top: 12, right: 16, left: 0, bottom: 8 }}>
                        <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.08)" />
                        <XAxis
                          dataKey="bucket"
                          tick={{ fill: "var(--on-surface-variant)", fontSize: 10 }}
                          tickFormatter={formatTimelineTick}
                          interval="preserveStartEnd"
                          minTickGap={28}
                        />
                        <YAxis tick={{ fill: "var(--on-surface-variant)", fontSize: 12 }} allowDecimals={false} />
                        <Tooltip
                          labelFormatter={formatTimelineTick}
                          contentStyle={{
                            background: "var(--surface-container-high)",
                            border: "1px solid rgba(255,255,255,0.12)",
                            borderRadius: 8
                          }}
                        />
                        <Line
                          type="monotone"
                          dataKey="count"
                          name="Acreditaciones"
                          stroke={CHART_COLORS[0]}
                          strokeWidth={2.5}
                          dot={{ r: 3, fill: CHART_COLORS[0] }}
                          activeDot={{ r: 5 }}
                        />
                      </LineChart>
                    </ResponsiveContainer>
                  )}
                </div>
              </section>

              <section className="card dashboard-chart-card dashboard-chart-card--wide">
                <h3 className="display-sm" style={{ fontSize: "1.2rem", marginTop: 0 }}>
                  Acreditaciones por operador
                </h3>
                <p style={{ margin: "0.25rem 0 0", fontSize: "0.85rem", color: "var(--on-surface-variant)" }}>
                  Total de acreditaciones registradas a nombre de cada usuario.
                </p>
                <div
                  className="dashboard-chart-body"
                  style={{ minHeight: Math.max(200, 48 + rankingBarData.length * 36) }}
                >
                  {rankingQuery.isLoading ? (
                    <p className="page-state" style={{ padding: "2rem 0" }}>
                      Cargando ranking…
                    </p>
                  ) : rankingBarData.length === 0 ? (
                    <p className="page-state" style={{ padding: "2rem 0" }}>
                      Nadie acreditó todavía, o no hay usuario asociado a las acreditaciones.
                    </p>
                  ) : (
                    <ResponsiveContainer width="100%" height={Math.max(200, 48 + rankingBarData.length * 36)}>
                      <BarChart
                        layout="vertical"
                        data={rankingBarData}
                        margin={{ top: 8, right: 24, left: 8, bottom: 8 }}
                      >
                        <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.08)" horizontal={false} />
                        <XAxis type="number" tick={{ fill: "var(--on-surface-variant)", fontSize: 12 }} allowDecimals={false} />
                        <YAxis
                          type="category"
                          dataKey="userName"
                          width={132}
                          tick={{ fill: "var(--on-surface-variant)", fontSize: 11 }}
                        />
                        <Tooltip
                          contentStyle={{
                            background: "var(--surface-container-high)",
                            border: "1px solid rgba(255,255,255,0.12)",
                            borderRadius: 8
                          }}
                        />
                        <Bar dataKey="count" name="Acreditaciones" radius={[0, 6, 6, 0]}>
                          {rankingBarData.map((_, i) => (
                            <Cell key={i} fill={CHART_COLORS[i % CHART_COLORS.length]} />
                          ))}
                        </Bar>
                      </BarChart>
                    </ResponsiveContainer>
                  )}
                </div>
              </section>
            </div>
          )}
        </div>
      ) : null}

      {tab === "Notas" && enableNotes ? (
        <EventNotesPanel eventId={id} eventKind={eventKind} />
      ) : null}

      {tab === "Configuración" ? (
        <RoleGuard roles={["SUPERADMIN", "ADMIN_VECINOS"]} fallback={<p className="message-warning">Sin permisos para configurar accesos al evento.</p>}>
          <EventAccessConfig eventId={id} />
        </RoleGuard>
      ) : null}

      <ConfirmTypeDialog
        open={showArchiveToSheets}
        title="Exportar a ACREDITADOS y borrar del sistema"
        message={`Se va a volcar TODA la nómina de "${eventQuery.data?.name ?? ""}" a una tabla en phpMyAdmin (base ACREDITADOS). Después se borran personas, importaciones y grupos de la app. El evento queda como archivo de consulta. No se puede deshacer.`}
        requiredText={eventQuery.data?.name ?? ""}
        requiredTextLabel={eventQuery.data?.name ?? ""}
        onCancel={() => setShowArchiveToSheets(false)}
        onConfirm={() => {
          if (!archiveToSheetsMutation.isPending) archiveToSheetsMutation.mutate();
        }}
        confirmLabel={archiveToSheetsMutation.isPending ? "Exportando…" : "Exportar y borrar"}
        danger
      />
      <ConfirmTypeDialog
        open={showDeleteEvent}
        title="Eliminar evento"
        message={`Vas a eliminar el evento "${eventQuery.data?.name ?? ""}". Se borrarán personas del evento, importaciones e informes. No se puede deshacer.`}
        requiredText={eventQuery.data?.name ?? ""}
        requiredTextLabel={eventQuery.data?.name ?? ""}
        onCancel={() => setShowDeleteEvent(false)}
        onConfirm={() => deleteEventMutation.mutate()}
        confirmLabel="Eliminar evento"
        danger
      />
      <ConfirmDialog
        open={Boolean(deletePersonTarget)}
        title="Quitar persona del evento"
        message={`¿Quitar a ${deletePersonTarget?.label ?? "esta persona"} de la nómina del evento? Dejará de figurar en la base y en acreditados.`}
        onCancel={() => setDeletePersonTarget(null)}
        onConfirm={() => deletePersonTarget && deletePersonMutation.mutate(deletePersonTarget.id)}
        confirmLabel="Quitar"
        danger
      />
      <ConfirmDialog
        open={Boolean(unaccreditPersonTarget)}
        title="Deshacer acreditación"
        message={`¿Revertir la acreditación de ${unaccreditPersonTarget?.label ?? "esta persona"}? Volverá a estado pendiente y seguirá en la nómina del evento.`}
        onCancel={() => setUnaccreditPersonTarget(null)}
        onConfirm={() =>
          unaccreditPersonTarget && unaccreditPersonMutation.mutate(unaccreditPersonTarget.id)
        }
        confirmLabel={unaccreditPersonMutation.isPending ? "Procesando…" : "Deshacer acreditación"}
        danger
      />
      <ConfirmTypeDialog
        open={bulkDeleteScope === "all"}
        title="Vaciar toda la base del evento"
        message={`Vas a vaciar TODA la base del evento "${eventQuery.data?.name ?? ""}". Se eliminarán pendientes y acreditadas, importadas y manuales. No se puede deshacer.`}
        requiredText={eventQuery.data?.name ?? ""}
        requiredTextLabel={eventQuery.data?.name ?? ""}
        onCancel={() => setBulkDeleteScope(null)}
        onConfirm={() => bulkDeletePeopleMutation.mutate("all")}
        confirmLabel="Vaciar toda la base"
        danger
      />
      <ConfirmTypeDialog
        open={bulkDeleteScope === "accredited"}
        title="Deshacer todas las acreditaciones"
        message={`Vas a revertir TODAS las acreditaciones del evento "${eventQuery.data?.name ?? ""}" (importadas y fuera de base). Las personas volverán a pendiente y permanecerán en la nómina.`}
        requiredText={eventQuery.data?.name ?? ""}
        requiredTextLabel={eventQuery.data?.name ?? ""}
        onCancel={() => setBulkDeleteScope(null)}
        onConfirm={() => bulkDeletePeopleMutation.mutate("accredited")}
        confirmLabel="Deshacer acreditaciones"
        danger
      />
      <ConfirmTypeDialog
        open={bulkDeleteScope === "accredited_imported"}
        title="Deshacer acreditaciones de esta lista"
        message={`Vas a revertir las acreditaciones de quienes venían de la planilla importada en "${eventQuery.data?.name ?? ""}". Volverán a pendiente y seguirán en Personas.`}
        requiredText={eventQuery.data?.name ?? ""}
        requiredTextLabel={eventQuery.data?.name ?? ""}
        onCancel={() => setBulkDeleteScope(null)}
        onConfirm={() => bulkDeletePeopleMutation.mutate("accredited_imported")}
        confirmLabel="Deshacer acreditaciones"
        danger
      />
      <ConfirmTypeDialog
        open={showCloseEvent}
        title="Cerrar acreditación del evento"
        message={`Una vez cerrada la acreditación, no se podrán registrar nuevas acreditaciones para "${eventQuery.data?.name ?? ""}". Sí se podrá consultar y exportar. Podés reabrirla más tarde.`}
        requiredText={eventQuery.data?.name ?? ""}
        requiredTextLabel={eventQuery.data?.name ?? ""}
        onCancel={() => setShowCloseEvent(false)}
        onConfirm={() => setEventStatusMutation.mutate("closed")}
        confirmLabel="CERRAR ACREDITACIÓN"
        danger
      />
      <ConfirmDialog
        open={showReopenEvent}
        title="Reabrir acreditación"
        message="Se vuelve a permitir acreditar personas en este evento."
        onCancel={() => setShowReopenEvent(false)}
        onConfirm={() => setEventStatusMutation.mutate("active")}
        confirmLabel="Reabrir"
      />
    </section>
  );
}
