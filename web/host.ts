// Small helpers every page shares (board, repo, home). Modelled on Paths & Points' web/host.ts.
import type { BoardStatus } from "../src/collab.ts";

export const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

export const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export const MOD = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl+";

/** localStorage is a per-viewer convenience only; it can throw or be empty. */
export const prefs = {
  get<T>(key: string, fallback: T): T {
    try {
      const v = localStorage.getItem(`dc:${key}`);
      return v === null ? fallback : (JSON.parse(v) as T);
    } catch {
      return fallback;
    }
  },
  set(key: string, value: unknown) {
    try {
      localStorage.setItem(`dc:${key}`, JSON.stringify(value));
    } catch {}
  },
};

const token = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("");
const ADJECTIVES = ["Amber", "Brisk", "Cobalt", "Dusky", "Ember", "Fern", "Gilded", "Hazel", "Indigo", "Jade", "Kindly", "Lucid", "Mossy", "Nimble", "Ochre", "Plucky", "Quiet", "Rosy", "Sage", "Teal"];
const ANIMALS = ["Otter", "Heron", "Lynx", "Finch", "Badger", "Marten", "Gecko", "Ibis", "Koala", "Lemur", "Moth", "Newt", "Orca", "Puffin", "Quail", "Raven", "Stoat", "Wren"];
const pick = <T,>(list: T[]) => list[crypto.getRandomValues(new Uint32Array(1))[0] % list.length];

/** Who you are on verdicts and comments: a name you give once, an id, and a key that lets only this browser delete what it wrote. */
export interface Commenter { id: string; name: string; secret: string }
export function commenter(): Commenter {
  let me = prefs.get<Commenter | null>("me", null);
  if (!me || !/^[a-z0-9]{16}$/.test(me.id) || !/^[a-z0-9]{32}$/.test(me.secret) || typeof me.name !== "string") {
    me = { id: token(16), secret: token(32), name: "" };
    prefs.set("me", me);
  }
  return me;
}
export function renameCommenter(name: string): Commenter {
  const me = { ...commenter(), name: name.replace(/\s+/g, " ").trim().slice(0, 40) || commenter().name };
  prefs.set("me", me);
  return me;
}
/** The name, asked for once (the first verdict or comment). Cancelling picks a random one, changeable later. */
export function ensureName(): Commenter {
  const me = commenter();
  if (me.name) return me;
  const typed = prompt("Your name, shown on your verdicts and comments:", "") ?? "";
  return renameCommenter(typed.trim() || `${pick(ADJECTIVES)} ${pick(ANIMALS)}`);
}

/** A steady color per author, so the same person reads the same everywhere. */
export function authorColor(id: string) {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return `hsl(${h % 360} 58% 46%)`;
}

/** "now", "5m", "3h", "2d", then a date. long: "just now", "5m ago", … */
export function ago(ts: number, long = false) {
  const s = (Date.now() - ts) / 1000;
  const sfx = long ? " ago" : "";
  if (s < 60) return long ? "just now" : "now";
  if (s < 3600) return `${Math.floor(s / 60)}m${sfx}`;
  if (s < 86400) return `${Math.floor(s / 3600)}h${sfx}`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}d${sfx}`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** A name with the agent mark when an agent wrote it. */
export const byline = (name: string | null, kind: string | null) =>
  kind === "agent" ? `<span class="agent">✦ ${escapeHtml(name || "agent")}</span>` : escapeHtml(name || "someone");

let toastTimer = 0;
export function toast(msg: string, ms = 2200) {
  const el = $("toast");
  if (!el) return;
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (el.hidden = true), ms);
}

export class HttpError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/** JSON in, JSON out; errors are {error} with a status. */
export async function api<T = unknown>(path: string, method = "GET", body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new HttpError(data?.error || `Request failed (${res.status})`, res.status);
  return data;
}

export async function copyText(text: string, done: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast(done);
  } catch {
    prompt("Copy this", text);
  }
}

/** Text highlighted on the page: Cmd+C should copy that, as usual. */
export const hasTextSelection = () => getSelection()?.isCollapsed === false;
export const inField = (t: EventTarget | null) => !!(t as HTMLElement | null)?.closest?.("input, textarea, select, [contenteditable]");

export const STATUS_LABEL: Record<BoardStatus, string> = {
  empty: "no rounds yet",
  capturing: "capturing",
  ready: "ready",
  nothing_to_see: "nothing to see",
};
export const statusPill = (s: BoardStatus) => `<span class="pill s-${s}">${STATUS_LABEL[s] ?? s}</span>`;
