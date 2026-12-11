import { badgeModel } from "../models/badges";
import { BADGE_ROLES, BadgeRole, cleanName, cleanOrganisation } from "./badges";
import { tr } from "./i18n";

export const MAX_IMPORT_ROWS = 500;
export const MAX_IMPORT_CHARS = 1_000_000;

/** Lower case, no accents, letters and digits only: "Gate Scanners" and "gate-scanners" read alike. */
export const fold = (text: unknown) =>
  String(text ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");

const COLUMNS: Record<"name" | "role" | "organisation", string[]> = {
  name: ["fullname", "name", "nom", "nomcomplet", "nometprenom", "nomprenom", "staff", "personne"],
  role: ["role", "position", "fonction", "categorie", "category", "poste"],
  organisation: ["organisation", "organization", "org", "organisationrepresented", "organizationrepresented", "company", "entreprise", "societe", "structure"],
};

/** Other ways to write a role, beside its key, label and code. */
const ROLE_NAMES: Record<string, string[]> = {
  security: ["securite", "agentdesecurite", "securityguard"],
  media: ["medias", "press", "presse", "journalist", "journaliste", "photographer", "photographe"],
  protocol: ["protocole"],
  promoters: ["promoter", "promoteur", "promoteurs"],
  agents: ["agent", "salesagent", "agentdevente"],
  gate: ["gatescanner", "gatescanners", "scanner", "scanners", "gatestaff", "controleur", "controleurs", "controle", "porte", "entree"],
};

/** The role a cell names among the event's `roles`, or null. Only the default roles have other ways to be written. */
export function roleFrom(cell: string, roles: BadgeRole[] = BADGE_ROLES) {
  const f = fold(cell);
  if (!f) return null;
  return roles.find((r) => [r.key, r.label, r.code, ...(ROLE_NAMES[r.key] || [])].some((name) => fold(name) === f)) || null;
}

/** Splits CSV text into rows of cells: a BOM, quotes, doubled quotes, and commas, semicolons or tabs. */
export function parseCsv(input: string): { rows: string[][]; delimiter: string } {
  const text = input.replace(/^﻿/, "");
  const firstLine = text.split(/\r\n|\n|\r/).find((l) => l.trim()) || "";
  const outside = firstLine.replace(/"[^"]*"/g, "");
  const delimiter = [",", ";", "\t"].map((d) => [d, outside.split(d).length - 1] as const).sort((a, b) => b[1] - a[1])[0];
  const sep = delimiter[1] > 0 ? delimiter[0] : ",";

  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
      } else cell += c;
    } else if (c === '"' && cell === "") quoted = true;
    else if (c === sep) { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some((x) => x.trim())) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x.trim())) rows.push(row);
  return { rows, delimiter: sep };
}

export interface ImportRow {
  line: number;
  fullName: string;
  role?: string;
  roleLabel?: string;
  /** What the file said for the role, as written. */
  roleText: string;
  organisation: string;
  error?: string;
}

export interface ImportPlan {
  problem?: string;
  delimiter?: string;
  rows: ImportRow[];
}

const sameKey = (name: string, role: string, org: string) => `${fold(name)}|${role}|${fold(org)}`;

/**
 * Reads a CSV of staff and says what would happen to every row, without changing anything: its role,
 * its organisation (In-house when empty), and what is wrong with it, if anything.
 */
export async function planImport(eventId: any, csv: string, roles: BadgeRole[] = BADGE_ROLES): Promise<ImportPlan> {
  if (csv.length > MAX_IMPORT_CHARS) return { rows: [], problem: tr("That file is too big. Split it into parts of up to 500 people") };
  const { rows: cells, delimiter } = parseCsv(csv);
  if (cells.length < 2) return { rows: [], delimiter, problem: tr("The file needs a first row with the column names, then one row for each person") };

  const header = cells[0].map(fold);
  const at = (names: string[]) => header.findIndex((h) => names.includes(h));
  const col = { name: at(COLUMNS.name), role: at(COLUMNS.role), organisation: at(COLUMNS.organisation) };
  if (col.name < 0 || col.role < 0) {
    return { rows: [], delimiter, problem: tr("The first row must name the columns: full name, role, and organisation (optional)") };
  }
  if (cells.length - 1 > MAX_IMPORT_ROWS) return { rows: [], delimiter, problem: tr("Import up to {max} people at a time", { max: MAX_IMPORT_ROWS }) };

  const existing = new Set(
    (await badgeModel.find({ event: eventId, status: "active" }).select("fullName role organisation")).map((b: any) => sameKey(b.fullName, b.role, b.organisation))
  );
  const seen = new Map<string, number>();
  const rows: ImportRow[] = cells.slice(1).map((cell, i) => {
    const line = i + 2;
    const fullName = cleanName(cell[col.name]);
    const role = roleFrom(cell[col.role] ?? "", roles);
    const organisation = cleanOrganisation(col.organisation >= 0 ? cell[col.organisation] : "");
    const row: ImportRow = { line, fullName, role: role?.key, roleLabel: role?.label, roleText: (cell[col.role] ?? "").trim(), organisation };
    if (!fullName) row.error = tr("The name is empty");
    else if ((cell[col.name] ?? "").trim().length > 80) row.error = tr("The name is longer than 80 characters");
    else if (!role) row.error = tr("\"{role}\" is not a role. Use {roles}", { role: row.roleText, roles: roles.map((r) => tr(r.label)).join(", ") });
    else {
      const key = sameKey(fullName, role.key, organisation);
      if (existing.has(key)) row.error = tr("This person already has a badge for this role");
      else if (seen.has(key)) row.error = tr("Same as line {line}", { line: seen.get(key) });
      else seen.set(key, line);
    }
    return row;
  });
  return { rows, delimiter };
}
