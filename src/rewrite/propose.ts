import { joinRanges } from '../compare/ranges.js';
import type { Auditor, AuditReport } from '../casebook/audit.js';
import { reportDigest } from '../casebook/review.js';
import type { Claim, Range } from '../claims/model.js';
import type { Comparison } from '../compare/evidence.js';
import type { BatchItem, DictionaryData, PreserveRequest } from '../io/schema.js';
import { canonical, Source } from '../text/source.js';
import type { Span } from '../text/source.js';
import { split } from '../text/segments.js';
import { simulate } from './compose.js';
import { overlaps } from './model.js';
import type { Citation, RewriteItem, RewritePacket, Suggestion, TextEdit, Verification } from './model.js';

export interface PacketContext {
  item: BatchItem;
  report: AuditReport;
  auditor: Auditor;
  dictionary: DictionaryData;
  preserved: Span[];
  focus?: string;
}

const active = (claim: Claim) =>
  claim.mode === 'asserted' || claim.mode === 'denied' || claim.mode === 'alternatives';

export function locatePreserved(item: BatchItem, request: PreserveRequest): Span[] {
  if (request.caseId !== item.caseId) {
    throw new Error('保留要求与核对件不符：' + request.caseId);
  }
  const source = new Source(item.listing);
  return request.fragments.map((fragment) => {
    const needle = canonical(fragment);
    const at = source.value.indexOf(needle);
    if (at < 0 || source.value.indexOf(needle, at + 1) >= 0) {
      throw new Error('保留片段须在商品说明中唯一出现：' + fragment);
    }
    return source.span(at, at + needle.length);
  });
}

function unitName(unit: 'mg' | 'um'): string {
  return unit === 'mg' ? '克' : '毫米';
}

function renderNumber(value: number): string {
  return value % 1000 === 0
    ? String(value / 1000)
    : (value / 1000).toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
}

// 区间只写成提取器能重新核对的单量值表达，开闭边界与证书结论一致。
function renderRange(range: Range, unit: 'mg' | 'um'): string | undefined {
  const { min, max, minClosed, maxClosed } = range;
  if (min !== null && max !== null) {
    if (!minClosed || !maxClosed) {
      return undefined;
    }
    if (min === max) {
      return renderNumber(min) + unitName(unit);
    }
    return renderNumber(min) + '至' + renderNumber(max) + unitName(unit);
  }
  if (min !== null) {
    return (minClosed ? '至少' : '超过') + renderNumber(min) + unitName(unit);
  }
  if (max !== null) {
    return (maxClosed ? '至多' : '小于') + renderNumber(max) + unitName(unit);
  }
  return undefined;
}

function cite(claim: Claim): Citation {
  return { claimId: claim.id, mode: claim.mode, values: [...claim.values], span: claim.span };
}

function soleClaim(report: AuditReport, claim: Claim): boolean {
  return report.listing.claims.filter((row) =>
    row.clause.start === claim.clause.start && row.clause.end === claim.clause.end).length === 1;
}

function partSurface(claim: Claim, evidence: Claim, dictionary: DictionaryData): string {
  const span = claim.scope ?? evidence.scope;
  if (span) {
    return span.text;
  }
  return dictionary.entries.find((entry) => entry.kind === 'part' && entry.code === claim.part)
    ?.aliases[0] ?? '';
}

// 删除整句时连同相邻分句标点一起去掉，避免留下孤立的逗号或句号。
function deleteEdit(item: BatchItem, claim: Claim): TextEdit {
  const source = new Source(item.listing);
  const segment = split(source.value).segments.find((row) => {
    const span = source.span(row.start, row.end);
    return span.start === claim.clause.start && span.end === claim.clause.end;
  });
  if (segment) {
    const next = source.value[segment.end];
    const prev = segment.start > 0 ? source.value[segment.start - 1] : undefined;
    if (next === ',') {
      const span = source.span(segment.start, segment.end + 1);
      return { start: span.start, end: span.end, text: '' };
    }
    if (prev !== undefined && ',.;!?\n'.includes(prev)) {
      const span = source.span(segment.start - 1, segment.end);
      return { start: span.start, end: span.end, text: '' };
    }
    if (next !== undefined && '.;!?'.includes(next)) {
      const span = source.span(segment.start, segment.end + 1);
      return { start: span.start, end: span.end, text: '' };
    }
  }
  return { start: claim.clause.start, end: claim.clause.end, text: '' };
}

interface Candidate {
  kind: Suggestion['kind'];
  edit: TextEdit;
  cites: Citation[];
  note: string;
}

function previewOf(claim: Claim, candidate: Candidate): { before: string; after: string } {
  if (candidate.kind === 'delete-clause') {
    return { before: claim.clause.text, after: '' };
  }
  if (candidate.kind === 'replace-clause') {
    return { before: claim.clause.text, after: candidate.edit.text };
  }
  const offset = candidate.edit.start - claim.clause.start;
  return {
    before: claim.clause.text,
    after: claim.clause.text.slice(0, offset) + candidate.edit.text +
      claim.clause.text.slice(offset + (candidate.edit.end - candidate.edit.start))
  };
}

function candidates(ctx: PacketContext, claim: Claim, blocked: string[]): Candidate[] {
  const pool = ctx.report.certificate.claims.filter((row) =>
    row.part === claim.part && row.feature === claim.feature && active(row));
  const result: Candidate[] = [];
  if (claim.range) {
    if (claim.mode !== 'denied') {
      const numeric = pool.filter((row) => row.range && row.unit === claim.unit && row.mode !== 'denied');
      if (numeric.length) {
        let joined = numeric[0].range!;
        let consistent = true;
        for (const row of numeric.slice(1)) {
          const merged = joinRanges(joined, row.range!);
          if (!merged) {
            consistent = false;
            break;
          }
          joined = merged;
        }
        if (!consistent) {
          blocked.push('证书量值限定相互冲突');
        } else {
          const text = numeric.length === 1 ? numeric[0].span.text : renderRange(joined, claim.unit!);
          const ids = numeric.map((row) => row.id).join('、');
          if (text === undefined) {
            blocked.push('证书区间无法写成单个可核对的量值');
          } else if (text !== claim.span.text) {
            result.push({
              kind: 'replace-term',
              edit: { start: claim.span.start, end: claim.span.end, text },
              cites: numeric.map(cite),
              note: numeric.length === 1
                ? '量值改用鉴定结论' + ids + '的原文"' + text + '"，保留区间限制'
                : '量值改为"' + text + '"，取自鉴定结论' + ids + '区间的交集'
            });
          }
        }
      }
    }
    return result;
  }
  for (const evidence of pool) {
    if (claim.mode === 'asserted' || claim.mode === 'alternatives') {
      if (evidence.mode !== 'denied') {
        if (evidence.span.text !== claim.span.text) {
          result.push({
            kind: 'replace-term',
            edit: { start: claim.span.start, end: claim.span.end, text: evidence.span.text },
            cites: [cite(evidence)],
            note: '将"' + claim.span.text + '"改为鉴定结论' + evidence.id +
              '的原文"' + evidence.span.text + '"，部件与陈述方式不变'
          });
        }
      } else if (evidence.cue && soleClaim(ctx.report, claim)) {
        const rendered = partSurface(claim, evidence, ctx.dictionary) + evidence.cue.text + evidence.span.text;
        result.push({
          kind: 'replace-clause',
          edit: { start: claim.clause.start, end: claim.clause.end, text: rendered },
          cites: [cite(evidence)],
          note: '整句按鉴定结论' + evidence.id + '改写为"' + rendered + '"，保留部件与否定表述'
        });
      }
    } else if (claim.mode === 'denied') {
      if (evidence.mode === 'denied') {
        if (evidence.span.text !== claim.span.text) {
          result.push({
            kind: 'replace-term',
            edit: { start: claim.span.start, end: claim.span.end, text: evidence.span.text },
            cites: [cite(evidence)],
            note: '将"' + claim.span.text + '"改为鉴定结论' + evidence.id +
              '的原文"' + evidence.span.text + '"，保留否定表述'
          });
        }
      } else if (soleClaim(ctx.report, claim)) {
        const rendered = partSurface(claim, evidence, ctx.dictionary) + evidence.span.text;
        result.push({
          kind: 'replace-clause',
          edit: { start: claim.clause.start, end: claim.clause.end, text: rendered },
          cites: [cite(evidence)],
          note: '整句按鉴定结论' + evidence.id + '改写为"' + rendered + '"，保留部件归属'
        });
      }
    }
  }
  return result;
}

function manualOf(comparison: Comparison, poolSize: number, blocked: string[]): RewriteItem['manual'] {
  let reason: string;
  if (blocked.some((row) => row.includes('保留'))) {
    reason = '可用改法与必须原样保留的公开文本冲突';
  } else if (poolSize === 0) {
    reason = '证书缺少同部件同属性的可用证据';
  } else if (blocked.length) {
    reason = '自动改法未通过复核，需人工办理';
  } else {
    reason = '没有可核对的自动改法';
  }
  return { reason, detail: blocked[0] ?? comparison.reason, evidence: [...comparison.evidence] };
}

function buildItem(
  ctx: PacketContext, claim: Claim, comparison: Comparison, nextId: () => string
): RewriteItem {
  const base = {
    claimId: claim.id,
    result: comparison.result,
    reason: comparison.reason,
    target: {
      part: claim.part,
      feature: claim.feature,
      mode: claim.mode,
      values: [...claim.values],
      span: claim.span,
      clause: claim.clause
    }
  };
  if (claim.part === null) {
    return {
      ...base, suggestions: [],
      manual: { reason: '声明部件未能确定', detail: comparison.reason, evidence: [...comparison.evidence] }
    };
  }
  const poolSize = ctx.report.certificate.claims.filter((row) =>
    row.part === claim.part && row.feature === claim.feature && active(row)).length;
  const blocked: string[] = [];
  const pool = candidates(ctx, claim, blocked);
  if (soleClaim(ctx.report, claim)) {
    pool.push({
      kind: 'delete-clause',
      edit: deleteEdit(ctx.item, claim),
      cites: [],
      note: '该声明缺少可核对的鉴定结论，建议删除整句'
    });
  }
  const suggestions: Suggestion[] = [];
  for (const candidate of pool) {
    if (ctx.preserved.some((kept) => overlaps(candidate.edit, kept))) {
      blocked.push('改法与必须原样保留的公开文本重叠');
      continue;
    }
    const sim = simulate(ctx.item, ctx.report, ctx.auditor, [{
      claimId: claim.id,
      expect: candidate.kind === 'delete-clause' ? 'delete' : 'replace',
      edit: candidate.edit
    }], ctx.preserved);
    if (!sim.ok) {
      blocked.push(...sim.failures);
      continue;
    }
    let verification: Verification | undefined;
    const resolved = (sim.resolved.get(claim.id) ?? [])[0];
    if (resolved && sim.report) {
      const found = sim.report.comparisons.find((row) => row.claimId === resolved.id);
      if (found) {
        verification = { result: found.result, reason: found.reason, evidence: [...found.evidence] };
      }
    }
    suggestions.push({
      id: nextId(),
      kind: candidate.kind,
      target: claim.id,
      edit: candidate.edit,
      preview: previewOf(claim, candidate),
      cites: candidate.cites,
      note: candidate.note,
      ...(verification ? { verification } : {})
    });
  }
  if (suggestions.length) {
    return { ...base, suggestions };
  }
  return { ...base, suggestions, manual: manualOf(comparison, poolSize, blocked) };
}

// 为一件商品说明生成改写建议包：
// 每条不被证书支持的声明给出可复核的改法，或留下待人工办理的理由。
export function buildPacket(ctx: PacketContext): RewritePacket {
  const comparisons = new Map(ctx.report.comparisons.map((row) => [row.claimId, row]));
  const problematic = ctx.report.listing.claims.filter((claim) => {
    const result = comparisons.get(claim.id)!.result;
    return result === 'contradicted' || result === 'inconclusive';
  });
  if (ctx.focus !== undefined) {
    if (!ctx.report.listing.claims.some((claim) => claim.id === ctx.focus)) {
      throw new Error('核对件中没有该声明：' + ctx.focus);
    }
    if (!problematic.some((claim) => claim.id === ctx.focus)) {
      throw new Error('声明已被证书支持，无需改写：' + ctx.focus);
    }
  }
  let sequence = 0;
  const nextId = () => 'r' + (sequence += 1);
  const items = problematic
    .filter((claim) => ctx.focus === undefined || claim.id === ctx.focus)
    .map((claim) => buildItem(ctx, claim, comparisons.get(claim.id)!, nextId));
  return {
    format: 'stone-rewrite-1',
    caseId: ctx.item.caseId,
    focus: ctx.focus ?? null,
    reportDigest: reportDigest(ctx.report),
    listingVersion: ctx.item.listingVersion,
    certificateVersion: ctx.item.certificateVersion,
    listingDigest: ctx.report.input.listingDigest,
    certificateDigest: ctx.report.input.certificateDigest,
    dictionaryDigest: ctx.report.input.dictionaryDigest,
    preserved: ctx.preserved,
    items
  };
}
