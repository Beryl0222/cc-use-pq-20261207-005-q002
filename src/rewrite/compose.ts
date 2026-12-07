import { canonical } from '../text/source.js';
import type { Span } from '../text/source.js';
import { digest } from '../casebook/audit.js';
import type { Auditor, AuditReport } from '../casebook/audit.js';
import type { Claim } from '../claims/model.js';
import type { BatchItem } from '../io/schema.js';
import { applyEdits, claimKey, overlaps, packetDigest } from './model.js';
import type { ApplyResult, RewritePacket, TextEdit } from './model.js';

export interface TargetEdit {
  claimId: string;
  expect: 'replace' | 'delete';
  edit: TextEdit;
}

export interface Simulation {
  ok: boolean;
  failures: string[];
  text: string;
  report?: AuditReport;
  resolved: Map<string, Claim[]>;
}

function sameEdit(a: TextEdit, b: TextEdit): boolean {
  return a.start === b.start && a.end === b.end && a.text === b.text;
}

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

// 把一组文字改动真正写到原文上并重新核对：
// 只有改写目标得到证书支持、其余声明的部件与结论都没有漂移时才算通过。
export function simulate(
  item: BatchItem, baseline: AuditReport, auditor: Auditor,
  targets: TargetEdit[], preserved: Span[]
): Simulation {
  const failures: string[] = [];
  const edits: TextEdit[] = [];
  for (const target of targets) {
    if (!edits.some((edit) => sameEdit(edit, target.edit))) {
      edits.push(target.edit);
    }
  }
  for (const edit of edits) {
    if (edit.start < 0 || edit.end > item.listing.length || edit.start >= edit.end) {
      failures.push('改法范围超出原文');
    }
  }
  const ordered = [...edits].sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < ordered.length; i += 1) {
    if (ordered[i].start < ordered[i - 1].end) {
      failures.push('所选改法的文字范围相互重叠');
    }
  }
  for (const edit of edits) {
    for (const kept of preserved) {
      if (overlaps(edit, kept)) {
        failures.push('改法与必须原样保留的公开文本重叠："' + kept.text + '"');
      }
    }
  }
  if (failures.length) {
    return { ok: false, failures, text: '', resolved: new Map() };
  }
  const { text, regions } = applyEdits(item.listing, edits);
  if (!text.trim()) {
    return { ok: false, failures: ['改写后文案为空'], text, resolved: new Map() };
  }
  const report = auditor.audit({ ...item, listing: text });
  const comparisons = new Map(report.comparisons.map((row) => [row.claimId, row]));
  const inRegion = (claim: Claim) =>
    regions.some((region) => claim.span.start < region.end && region.start < claim.span.end);
  const targetIds = new Set(targets.map((target) => target.claimId));
  const surviving = baseline.listing.claims.filter((claim) => !targetIds.has(claim.id));
  const wanted = new Map<string, number>();
  for (const claim of surviving) {
    bump(wanted, claimKey(claim));
  }
  const got = new Map<string, number>();
  for (const claim of report.listing.claims.filter((row) => !inRegion(row))) {
    bump(got, claimKey(claim));
  }
  for (const [key, count] of wanted) {
    if ((got.get(key) ?? 0) !== count) {
      const claim = surviving.find((row) => claimKey(row) === key)!;
      failures.push('改写后原有声明"' + claim.span.text + '"的部件、范围或结论发生变化');
    }
  }
  for (const [key, count] of got) {
    if ((wanted.get(key) ?? 0) !== count) {
      const claim = report.listing.claims.find((row) => !inRegion(row) && claimKey(row) === key)!;
      failures.push('改写后出现未预期的声明"' + claim.span.text + '"');
    }
  }
  for (const claim of report.listing.claims.filter(inRegion)) {
    const comparison = comparisons.get(claim.id)!;
    if (comparison.result !== 'supported') {
      failures.push('改写后的声明"' + claim.span.text + '"仍未被证书支持：' + comparison.reason);
    }
  }
  const resolved = new Map<string, Claim[]>();
  const baseById = new Map(baseline.listing.claims.map((claim) => [claim.id, claim]));
  for (const target of targets) {
    if (target.expect === 'delete') {
      resolved.set(target.claimId, []);
      continue;
    }
    const base = baseById.get(target.claimId);
    const index = edits.findIndex((edit) => sameEdit(edit, target.edit));
    const region = index < 0 ? undefined : regions[index];
    const found = !base || !region ? [] : report.listing.claims.filter((claim) =>
      claim.span.start < region.end && region.start < claim.span.end &&
      claim.part === base.part && claim.feature === base.feature &&
      comparisons.get(claim.id)!.result === 'supported');
    if (!found.length) {
      failures.push('声明 ' + target.claimId + ' 改写后仍未得到证书支持');
    }
    resolved.set(target.claimId, found);
  }
  const knownIssues = baseline.listing.issues.map((issue) => issue.rule + ':' + (issue.span?.text ?? ''));
  for (const issue of report.listing.issues) {
    const key = issue.rule + ':' + (issue.span?.text ?? '');
    const at = knownIssues.indexOf(key);
    if (at < 0) {
      failures.push('改写引入新的文字问题：' + issue.detail);
    } else {
      knownIssues.splice(at, 1);
    }
  }
  const folded = canonical(text);
  for (const kept of preserved) {
    if (!folded.includes(canonical(kept.text))) {
      failures.push('必须保留的公开文本在改写后缺失："' + kept.text + '"');
    }
  }
  return { ok: failures.length === 0, failures, text, report, resolved };
}

// 编辑一次可采纳来自不同问题的多条改法：
// 这里把所选改法放到同一份文案上重新核对，而不是凭逐条结论推断组合也成立。
export function applySelection(
  ctx: { item: BatchItem; report: AuditReport; auditor: Auditor; preserved: Span[] },
  packet: RewritePacket,
  select: string[]
): ApplyResult {
  const suggestions = new Map(packet.items.flatMap((item) =>
    item.suggestions.map((suggestion) => [suggestion.id, suggestion] as const)));
  const chosen = select.map((id) => {
    const found = suggestions.get(id);
    if (!found) {
      throw new Error('改法不在建议范围内：' + id);
    }
    return found;
  });
  const perTarget = new Set<string>();
  for (const suggestion of chosen) {
    if (perTarget.has(suggestion.target)) {
      throw new Error('同一处声明只能选择一种改法：' + suggestion.target);
    }
    perTarget.add(suggestion.target);
  }
  const sim = simulate(ctx.item, ctx.report, ctx.auditor, chosen.map((suggestion) => ({
    claimId: suggestion.target,
    expect: suggestion.kind === 'delete-clause' ? 'delete' : 'replace',
    edit: suggestion.edit
  })), ctx.preserved);
  if (!sim.ok || !sim.report) {
    throw new Error('所选改法组合后未通过复核：' + sim.failures.join('；'));
  }
  const report = sim.report;
  const comparisons = new Map(report.comparisons.map((row) => [row.claimId, row]));
  const baseComparisons = new Map(ctx.report.comparisons.map((row) => [row.claimId, row]));
  const targetIds = new Set(chosen.map((suggestion) => suggestion.target));
  const fresh = new Map<string, Claim[]>();
  for (const claim of report.listing.claims) {
    const key = claimKey(claim);
    fresh.set(key, [...(fresh.get(key) ?? []), claim]);
  }
  const preservedClaims = ctx.report.listing.claims
    .filter((claim) => !targetIds.has(claim.id) && baseComparisons.get(claim.id)!.result === 'supported')
    .map((claim) => {
      const match = (fresh.get(claimKey(claim)) ?? [])[0];
      return {
        claimId: claim.id,
        text: claim.span.text,
        result: match ? comparisons.get(match.id)!.result : ('inconclusive' as const)
      };
    });
  const certById = new Map(report.certificate.claims.map((claim) => [claim.id, claim]));
  const verifiedClaims = chosen.flatMap((suggestion) => {
    if (suggestion.kind === 'delete-clause') {
      return [];
    }
    return (sim.resolved.get(suggestion.target) ?? []).map((claim) => {
      const comparison = comparisons.get(claim.id)!;
      return {
        suggestion: suggestion.id,
        text: claim.span.text,
        part: claim.part,
        feature: claim.feature,
        result: comparison.result,
        reason: comparison.reason,
        evidence: comparison.evidence.map((id) => ({ claimId: id, text: certById.get(id)?.span.text ?? '' }))
      };
    });
  });
  const remaining = report.listing.claims
    .filter((claim) => ['contradicted', 'inconclusive'].includes(comparisons.get(claim.id)!.result))
    .map((claim) => {
      const comparison = comparisons.get(claim.id)!;
      return { claimId: claim.id, text: claim.span.text, result: comparison.result, reason: comparison.reason };
    });
  const folded = canonical(sim.text);
  return {
    format: 'stone-rewrite-apply-1',
    caseId: ctx.item.caseId,
    packet: packetDigest(packet),
    applied: chosen.map((suggestion) => ({
      id: suggestion.id,
      kind: suggestion.kind,
      target: suggestion.target,
      preview: suggestion.preview,
      cites: suggestion.cites
    })),
    text: {
      before: ctx.item.listing,
      after: sim.text,
      listingVersion: ctx.item.listingVersion,
      afterDigest: digest(sim.text)
    },
    recheck: {
      decision: report.decision,
      totals: report.totals,
      preservedClaims,
      verifiedClaims,
      remaining,
      preservedText: ctx.preserved.map((kept) => ({
        text: kept.text,
        kept: folded.includes(canonical(kept.text))
      }))
    }
  };
}
