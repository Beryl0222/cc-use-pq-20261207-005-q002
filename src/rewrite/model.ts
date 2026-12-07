import { digest } from '../casebook/audit.js';
import type { Decision, FindingTotals } from '../casebook/audit.js';
import type { Claim } from '../claims/model.js';
import type { Relation } from '../compare/evidence.js';
import type { Span } from '../text/source.js';

export interface TextEdit {
  start: number;
  end: number;
  text: string;
}

export interface Citation {
  claimId: string;
  mode: Claim['mode'];
  values: string[];
  span: Span;
}

export interface Verification {
  result: Relation;
  reason: string;
  evidence: string[];
}

export interface Suggestion {
  id: string;
  kind: 'replace-term' | 'replace-clause' | 'delete-clause';
  target: string;
  edit: TextEdit;
  preview: { before: string; after: string };
  cites: Citation[];
  note: string;
  verification?: Verification;
}

export interface RewriteItem {
  claimId: string;
  result: Relation;
  reason: string;
  target: {
    part: string | null;
    feature: Claim['feature'];
    mode: Claim['mode'];
    values: string[];
    span: Span;
    clause: Span;
  };
  suggestions: Suggestion[];
  manual?: { reason: string; detail: string; evidence: string[] };
}

export interface RewritePacket {
  format: 'stone-rewrite-1';
  caseId: string;
  focus: string | null;
  reportDigest: string;
  listingVersion: string;
  certificateVersion: string;
  listingDigest: string;
  certificateDigest: string;
  dictionaryDigest: string;
  preserved: Span[];
  items: RewriteItem[];
}

export interface ApplyResult {
  format: 'stone-rewrite-apply-1';
  caseId: string;
  packet: string;
  applied: Array<{
    id: string;
    kind: Suggestion['kind'];
    target: string;
    preview: { before: string; after: string };
    cites: Citation[];
  }>;
  text: { before: string; after: string; listingVersion: string; afterDigest: string };
  recheck: {
    decision: Decision;
    totals: FindingTotals;
    preservedClaims: Array<{ claimId: string; text: string; result: Relation }>;
    verifiedClaims: Array<{
      suggestion: string;
      text: string;
      part: string | null;
      feature: Claim['feature'];
      result: Relation;
      reason: string;
      evidence: Array<{ claimId: string; text: string }>;
    }>;
    remaining: Array<{ claimId: string; text: string; result: Relation; reason: string }>;
    preservedText: Array<{ text: string; kept: boolean }>;
  };
}

export function claimKey(claim: Claim): string {
  return JSON.stringify([
    claim.part, claim.feature, claim.mode, claim.values, claim.unit ?? null, claim.range ?? null
  ]);
}

export function overlaps(a: { start: number; end: number }, b: { start: number; end: number }): boolean {
  return a.start < b.end && b.start < a.end;
}

export function applyEdits(
  text: string, edits: TextEdit[]
): { text: string; regions: Array<{ start: number; end: number }> } {
  const order = edits.map((edit, index) => ({ edit, index }))
    .sort((a, b) => a.edit.start - b.edit.start || a.edit.end - b.edit.end);
  const regions: Array<{ start: number; end: number }> = new Array(edits.length);
  let result = '';
  let cursor = 0;
  let delta = 0;
  for (const { edit, index } of order) {
    result += text.slice(cursor, edit.start) + edit.text;
    regions[index] = { start: edit.start + delta, end: edit.start + delta + edit.text.length };
    delta += edit.text.length - (edit.end - edit.start);
    cursor = edit.end;
  }
  return { text: result + text.slice(cursor), regions };
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sorted);
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => [key, sorted(entry)]));
  }
  return value;
}

export function packetDigest(packet: RewritePacket): string {
  return digest(JSON.stringify(sorted(packet)));
}
