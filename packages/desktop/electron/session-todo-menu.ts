/**
 * Windows Electron session-todo tray snapshot (design 23 §4 / design 25 §5.10):
 * the pure validation and label projection of the Swift SessionTodoStatusMenu
 * contract. The page publishes a bounded attention snapshot; the main process
 * keeps the last valid snapshot per live document and rebuilds the tray menu.
 *
 * Validation mirrors Swift SessionTodoStatusMenu.publish exactly:
 *   - items is an array of at most 8 entries;
 *   - remaining is a non-negative integer and (remaining === 0 || items.length === 8);
 *   - every item has non-empty bounded text fields, a known kind and a boolean stale;
 *   - any malformed item rejects the whole snapshot (never a partial list).
 */
import type { ShellStrings } from '../shell-locale.ts'

/** Maximum number of entries the tray renders (Swift MENU_LIMIT = 8). */
export const SESSION_TODO_MENU_LIMIT = 8

/** Attention kinds projected by the renderer (packages/renderer/src/session-todo-menu.ts). */
export const SESSION_TODO_KINDS = ['approval', 'plan-review', 'question', 'completed'] as const
export type SessionTodoKind = (typeof SESSION_TODO_KINDS)[number]

/** One validated tray entry (field limits mirror the Swift decoder). */
export interface SessionTodoMenuItem {
  readonly sourceId: string
  readonly sourceFingerprint: string
  readonly sessionId: string
  readonly title: string
  readonly sourceLabel: string
  readonly kind: SessionTodoKind
  readonly stale: boolean
}

/** Bounded snapshot published by the live shell document. */
export interface SessionTodoSnapshot {
  readonly items: readonly SessionTodoMenuItem[]
  readonly remaining: number
}

/** Selection pushed back to the page when a tray entry is clicked. */
export interface SessionTodoOpenTarget {
  readonly sourceId: string
  readonly sourceFingerprint: string
  readonly sessionId: string
}

/** Private preload ↔ main channel returning the current main-frame document id. */
export const SESSION_TODO_DOCUMENT_CHANNEL = 'dsh-desktop:session-todo-document-id'

/** Snapshot bound to the owning shell document generation (stored by main). */
export interface SessionTodoSnapshotBinding {
  readonly documentId: string
  readonly snapshot: SessionTodoSnapshot
}

type UnknownRecord = Record<string, unknown>

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Non-empty string no longer than `limit` UTF-16 code units (Swift text(_:limit:)). */
function boundedText(record: UnknownRecord, key: string, limit: number): string | null {
  const value = record[key]
  if (typeof value !== 'string' || value.length === 0 || value.length > limit) return null
  return value
}

/** Parse one untrusted publish payload; null means reject (return false to the page). */
export function parseSessionTodoSnapshot(payload: unknown): SessionTodoSnapshot | null {
  if (!isRecord(payload)) return null
  const rawItems = payload.items
  if (!Array.isArray(rawItems) || rawItems.length > SESSION_TODO_MENU_LIMIT) return null
  const remaining = payload.remaining
  if (typeof remaining !== 'number' || !Number.isInteger(remaining) || remaining < 0) return null
  if (remaining !== 0 && rawItems.length !== SESSION_TODO_MENU_LIMIT) return null
  const items: SessionTodoMenuItem[] = []
  for (const raw of rawItems) {
    if (!isRecord(raw)) return null
    const sourceId = boundedText(raw, 'sourceId', 256)
    const sourceFingerprint = boundedText(raw, 'sourceFingerprint', 64)
    const sessionId = boundedText(raw, 'sessionId', 256)
    const title = boundedText(raw, 'title', 256)
    const sourceLabel = boundedText(raw, 'sourceLabel', 128)
    const kind = raw.kind
    const stale = raw.stale
    if (
      sourceId === null ||
      sourceFingerprint === null ||
      sessionId === null ||
      title === null ||
      sourceLabel === null ||
      typeof kind !== 'string' ||
      !(SESSION_TODO_KINDS as readonly string[]).includes(kind) ||
      typeof stale !== 'boolean'
    )
      return null
    items.push({
      sourceId,
      sourceFingerprint,
      sessionId,
      title,
      sourceLabel,
      kind: kind as SessionTodoKind,
      stale,
    })
  }
  return { items, remaining }
}

/** Parse the private publish wrapper `{ documentId, snapshot }` sent by preload. */
export function parseSessionTodoPublish(payload: unknown): SessionTodoSnapshotBinding | null {
  if (!isRecord(payload)) return null
  const documentId = payload.documentId
  if (typeof documentId !== 'string' || documentId.length === 0 || documentId.length > 128) return null
  const snapshot = parseSessionTodoSnapshot(payload.snapshot)
  if (snapshot === null) return null
  return { documentId, snapshot }
}

/** True only when the binding belongs to the current main-frame document. */
export function sessionTodoDocumentMatches(
  binding: SessionTodoSnapshotBinding | null,
  documentId: string | null,
): boolean {
  return binding !== null && documentId !== null && binding.documentId === documentId
}

/** Tray click double-check: current document generation + still-current snapshot target. */
export function sessionTodoSelectionAllowed(
  binding: SessionTodoSnapshotBinding | null,
  documentId: string | null,
  target: SessionTodoOpenTarget,
): boolean {
  return (
    sessionTodoDocumentMatches(binding, documentId) &&
    binding !== null &&
    sessionTodoSnapshotContains(binding.snapshot, target)
  )
}

/** Collapse whitespace and cut to `limit` code points (Swift SessionTodoMenuItem.label). */
function labelText(value: string, limit: number): string {
  const line = value.split(/\s+/u).filter(Boolean).join(' ')
  const chars = Array.from(line)
  return chars.length <= limit ? line : `${chars.slice(0, limit).join('')}…`
}

const KIND_LABEL_KEYS = {
  approval: 'trayTodoApproval',
  'plan-review': 'trayTodoPlanReview',
  question: 'trayTodoQuestion',
  completed: 'trayTodoCompleted',
} as const satisfies Record<SessionTodoKind, keyof ShellStrings>

/** Tray label for one entry: title · kind text · source label [· stale]. */
export function sessionTodoMenuLabel(item: SessionTodoMenuItem, copy: ShellStrings): string {
  const parts = [labelText(item.title, 56), copy[KIND_LABEL_KEYS[item.kind]], labelText(item.sourceLabel, 24)]
  if (item.stale) parts.push(copy.trayTodoStale)
  return parts.join(' · ')
}

/** Push-back target for one tray selection. */
export function sessionTodoOpenTarget(item: SessionTodoMenuItem): SessionTodoOpenTarget {
  return {
    sourceId: item.sourceId,
    sourceFingerprint: item.sourceFingerprint,
    sessionId: item.sessionId,
  }
}

/** True when the selection still belongs to the current snapshot (Swift contains(openPayload)). */
export function sessionTodoSnapshotContains(
  snapshot: SessionTodoSnapshot | null,
  target: SessionTodoOpenTarget,
): boolean {
  if (snapshot === null) return false
  return snapshot.items.some(
    item =>
      item.sourceId === target.sourceId &&
      item.sourceFingerprint === target.sourceFingerprint &&
      item.sessionId === target.sessionId,
  )
}
