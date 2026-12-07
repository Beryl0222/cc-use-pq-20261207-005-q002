import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Auditor } from '../src/casebook/audit.js';
import { asLines } from '../src/io/documents.js';
import { buildPacket, locatePreserved } from '../src/rewrite/propose.js';
import { simulate } from '../src/rewrite/compose.js';
import { packetDigest } from '../src/rewrite/model.js';
import type { RewritePacket } from '../src/rewrite/model.js';
import { main } from '../src/cli.js';
import { pair, sampleDictionary } from './support.js';
import type { Span } from '../src/text/source.js';

const dictionary = sampleDictionary();

function packetFor(listing: string, certificate: string, preserved: Span[] = []) {
  const auditor = new Auditor(dictionary);
  const item = pair(listing, certificate);
  const report = auditor.audit(item);
  const packet = buildPacket({ item, report, auditor, dictionary, preserved });
  return { item, report, auditor, packet };
}

function preserved(item: { caseId: string; listing: string }, fragments: string[]): Span[] {
  return locatePreserved(
    { caseId: item.caseId, listing: item.listing, certificate: '', listingVersion: 'a', certificateVersion: 'b' },
    { caseId: item.caseId, fragments }
  );
}

test('只有第一项不准确时按证书改写，保留第二句的有效声明', () => {
  const { packet } = packetFor('主石为翡翠，配石并未染色。', '主石为玉石。配石未见染色。');
  assert.equal(packet.items.length, 1);
  const item = packet.items[0];
  assert.equal(item.claimId, 'c1');
  assert.equal(item.result, 'inconclusive');
  assert.deepEqual(item.suggestions.map((row) => row.kind), ['replace-term', 'delete-clause']);
  const replace = item.suggestions[0];
  assert.equal(replace.edit.text, '玉石');
  assert.equal(replace.preview.before, '主石为翡翠');
  assert.equal(replace.preview.after, '主石为玉石');
  assert.deepEqual(replace.cites.map((row) => row.claimId), ['c1']);
  assert.equal(replace.cites[0].span.text, '玉石');
  assert.equal(replace.verification?.result, 'supported');
  assert.match(replace.note, /玉石/);
});

test('删除沿用主语的前句会让后句改绑，改写不予提供', () => {
  const { item, report, auditor, packet } = packetFor('主石为翡翠，并未染色。', '主石为玉石，未见染色。');
  assert.equal(report.listing.claims[1].part, 'main');
  assert.deepEqual(packet.items[0].suggestions.map((row) => row.kind), ['replace-term']);
  const sim = simulate(item, report, auditor,
    [{ claimId: 'c1', expect: 'delete', edit: { start: 0, end: 6, text: '' } }], []);
  assert.equal(sim.ok, false);
  assert.match(sim.failures.join('；'), /部件、范围或结论发生变化/);
});

test('同一否定范围的两个部件不被改绑到整件或另一部件', () => {
  const { packet } = packetFor('主石和配石均未染色。', '主石未见染色。配石已染色。');
  const item = packet.items[0];
  assert.equal(item.result, 'contradicted');
  assert.deepEqual(item.suggestions.map((row) => row.kind), ['replace-clause']);
  const suggestion = item.suggestions[0];
  assert.equal(suggestion.preview.before, '主石和配石均未染色');
  assert.equal(suggestion.preview.after, '配石染色');
  assert.deepEqual(suggestion.verification?.evidence, ['c2']);
  const missing = packetFor('主石和配石均未染色。', '主石未见染色。');
  assert.equal(missing.packet.items[0].suggestions.length, 0);
  assert.match(missing.packet.items[0].manual!.reason, /缺少/);
});

test('同一处存在两套可用证据时给出分别有效的改法', () => {
  const { packet } = packetFor('主石为翡翠。', '主石为和田玉。主石为玉石。');
  const suggestions = packet.items[0].suggestions;
  assert.deepEqual(suggestions.map((row) => row.edit.text), ['和田玉', '玉石']);
  assert.deepEqual(suggestions.map((row) => row.cites[0].claimId), ['c1', 'c2']);
  assert.ok(suggestions.every((row) => row.verification?.result === 'supported'));
});

test('量值改写保留区间限制并引用全部鉴定证据', () => {
  const { packet } = packetFor('主石重量6至7克。', '主石重量至少4克，至多5克。');
  const suggestion = packet.items[0].suggestions[0];
  assert.equal(suggestion.edit.text, '4至5克');
  assert.deepEqual(suggestion.cites.map((row) => row.claimId), ['c1', 'c2']);
  assert.deepEqual(suggestion.verification?.evidence, ['c1', 'c2']);
  const single = packetFor('主石重量至少2克。', '主石重量7克拉。');
  assert.equal(single.packet.items[0].suggestions[0].edit.text, '7克拉');
});

test('否定表述在换词后保留，断言与否定的转换整句进行', () => {
  const denied = packetFor('主石未染色。', '主石未经注胶。');
  const swap = denied.packet.items[0].suggestions[0];
  assert.equal(swap.kind, 'replace-term');
  assert.equal(swap.preview.after, '主石未注胶');
  assert.equal(swap.verification?.result, 'supported');
  const flipped = packetFor('配石染色。', '配石未见染色。');
  const rendered = flipped.packet.items[0].suggestions[0];
  assert.equal(rendered.kind, 'replace-clause');
  assert.equal(rendered.preview.after, '配石未见染色');
  assert.equal(rendered.verification?.result, 'supported');
});

test('必须原样保留的公开文本排除与其冲突的改法', () => {
  const item = pair('主石为翡翠，配石并未染色。', '主石为玉石。配石未见染色。');
  const untouched = packetFor(item.listing, item.certificate, preserved(item, ['配石并未染色']));
  assert.equal(untouched.packet.items[0].suggestions.length, 2);
  const blocked = packetFor(item.listing, item.certificate, preserved(item, ['主石为翡翠']));
  assert.equal(blocked.packet.items[0].suggestions.length, 0);
  assert.match(blocked.packet.items[0].manual!.reason, /保留/);
  assert.throws(() => preserved(item, ['玛瑙']), /唯一/);
  const twice = pair('主石为翡翠，配石为翡翠。', '主石为玉石。配石为玻璃。');
  assert.throws(() => preserved(twice, ['翡翠']), /唯一/);
});

test('找不到不违背保留要求的改法时保留待人工办理的理由', () => {
  const missing = packetFor('主石为翡翠。', '配石为玻璃。');
  const item = missing.packet.items[0];
  assert.equal(item.suggestions.length, 0);
  assert.match(item.manual!.reason, /缺少/);
  const conflict = packetFor('主石为翡翠。', '主石为和田玉。主石为岫玉。');
  assert.equal(conflict.packet.items[0].suggestions.length, 0);
  assert.match(conflict.packet.items[0].manual!.detail, /冲突/);
});

test('建议包对同一材料保持稳定，指纹覆盖原文与鉴定结论', () => {
  const first = packetFor('主石为翡翠，配石并未染色。', '主石为玉石。配石未见染色。');
  const second = packetFor('主石为翡翠，配石并未染色。', '主石为玉石。配石未见染色。');
  assert.equal(packetDigest(first.packet), packetDigest(second.packet));
  const changed = packetFor('主石为翡翠，配石并未染色。', '主石为和田玉。配石未见染色。');
  assert.notEqual(packetDigest(first.packet), packetDigest(changed.packet));
});

async function runCli(argv: string[]): Promise<string> {
  let output = '';
  await main(argv, (value) => { output += value; });
  return output;
}

test('工作台生成建议、组合采纳并重新核对生成新文案', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'stone-rewrite-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dict = 'fixtures/dictionary.json';
  const input = join(home, 'cases.jsonl');
  const row = pair('主石为翡翠，配石并未染色。', '主石为玉石。配石未见染色。', 'case-a');
  await writeFile(input, asLines([row]));

  const packet = JSON.parse(await runCli(['rewrite', '--case', 'case-a', '--input', input, '--dictionary', dict])) as RewritePacket;
  assert.equal(packet.format, 'stone-rewrite-1');
  assert.equal(packet.items.length, 1);
  const digest = packetDigest(packet);

  const edits = join(home, 'edits.json');
  await writeFile(edits, JSON.stringify({ caseId: 'case-a', packet: digest, select: ['r1'] }));
  const applied = JSON.parse(await runCli(['apply', '--case', 'case-a', '--edits', edits, '--input', input, '--dictionary', dict]));
  assert.equal(applied.text.after, '主石为玉石，配石并未染色。');
  assert.equal(applied.recheck.decision, 'consistent');
  assert.deepEqual(applied.recheck.preservedClaims.map((row: { claimId: string }) => row.claimId), ['c2']);
  assert.equal(applied.recheck.verifiedClaims[0].text, '玉石');
  assert.deepEqual(applied.recheck.verifiedClaims[0].evidence, [{ claimId: 'c1', text: '玉石' }]);
  assert.equal(applied.recheck.remaining.length, 0);

  await writeFile(edits, JSON.stringify({ caseId: 'case-a', packet: digest, select: ['r2'] }));
  const deleted = JSON.parse(await runCli(['apply', '--case', 'case-a', '--edits', edits, '--input', input, '--dictionary', dict]));
  assert.equal(deleted.text.after, '配石并未染色。');
  assert.equal(deleted.recheck.decision, 'consistent');

  await writeFile(edits, JSON.stringify({ caseId: 'case-a', packet: digest, select: ['r1', 'r2'] }));
  await assert.rejects(
    () => runCli(['apply', '--case', 'case-a', '--edits', edits, '--input', input, '--dictionary', dict]),
    /同一处声明只能选择一种改法/);
  await writeFile(edits, JSON.stringify({ caseId: 'case-a', packet: digest, select: ['r9'] }));
  await assert.rejects(
    () => runCli(['apply', '--case', 'case-a', '--edits', edits, '--input', input, '--dictionary', dict]),
    /不在建议范围/);
});

test('预览后原文或鉴定结论变化时必须重新确认建议', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'stone-stale-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dict = 'fixtures/dictionary.json';
  const input = join(home, 'cases.jsonl');
  const row = pair('主石为翡翠，配石并未染色。', '主石为玉石。配石未见染色。', 'case-b');
  await writeFile(input, asLines([row]));
  const packet = JSON.parse(await runCli(['rewrite', '--case', 'case-b', '--input', input, '--dictionary', dict])) as RewritePacket;
  const edits = join(home, 'edits.json');
  await writeFile(edits, JSON.stringify({ caseId: 'case-b', packet: packetDigest(packet), select: ['r1'] }));
  await writeFile(input, asLines([{ ...row, certificate: '主石为和田玉。配石未见染色。' }]));
  await assert.rejects(
    () => runCli(['apply', '--case', 'case-b', '--edits', edits, '--input', input, '--dictionary', dict]),
    /已变化/);
  await writeFile(input, asLines([{ ...row, listing: '主石为翡翠。配石并未染色。' }]));
  await assert.rejects(
    () => runCli(['apply', '--case', 'case-b', '--edits', edits, '--input', input, '--dictionary', dict]),
    /已变化/);
});

test('保留要求参与建议指纹，生成时逐条确认完整', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'stone-preserve-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dict = 'fixtures/dictionary.json';
  const input = join(home, 'cases.jsonl');
  const preserve = join(home, 'preserve.json');
  const row = pair('主石为翡翠，配石并未染色。', '主石为玉石。配石未见染色。', 'case-c');
  await writeFile(input, asLines([row]));
  await writeFile(preserve, JSON.stringify({ caseId: 'case-c', fragments: ['配石并未染色'] }));
  const args = ['--case', 'case-c', '--input', input, '--dictionary', dict, '--preserve', preserve];
  const packet = JSON.parse(await runCli(['rewrite', ...args])) as RewritePacket;
  assert.equal(packet.preserved[0].text, '配石并未染色');
  const edits = join(home, 'edits.json');
  await writeFile(edits, JSON.stringify({ caseId: 'case-c', packet: packetDigest(packet), select: ['r1'] }));
  const applied = JSON.parse(await runCli(['apply', ...args, '--edits', edits]));
  assert.deepEqual(applied.recheck.preservedText, [{ text: '配石并未染色', kept: true }]);
  await assert.rejects(
    () => runCli(['apply', '--case', 'case-c', '--input', input, '--dictionary', dict, '--edits', edits]),
    /已变化/);
});

test('组合多条改法时整体复核，未处理的声明继续留待办理', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'stone-compose-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dict = 'fixtures/dictionary.json';
  const input = join(home, 'cases.jsonl');
  const row = pair('主石为翡翠，配石为翡翠。', '主石为玉石。配石为玻璃。', 'case-d');
  await writeFile(input, asLines([row]));
  const packet = JSON.parse(await runCli(['rewrite', '--case', 'case-d', '--input', input, '--dictionary', dict])) as RewritePacket;
  assert.equal(packet.items.length, 2);
  const edits = join(home, 'edits.json');
  await writeFile(edits, JSON.stringify({ caseId: 'case-d', packet: packetDigest(packet), select: ['r1', 'r3'] }));
  const both = JSON.parse(await runCli(['apply', '--case', 'case-d', '--edits', edits, '--input', input, '--dictionary', dict]));
  assert.equal(both.text.after, '主石为玉石，配石为玻璃。');
  assert.equal(both.recheck.decision, 'consistent');
  assert.equal(both.recheck.verifiedClaims.length, 2);
  await writeFile(edits, JSON.stringify({ caseId: 'case-d', packet: packetDigest(packet), select: ['r1'] }));
  const partial = JSON.parse(await runCli(['apply', '--case', 'case-d', '--edits', edits, '--input', input, '--dictionary', dict]));
  assert.equal(partial.recheck.decision, 'mismatch');
  assert.equal(partial.recheck.remaining.length, 1);
  assert.equal(partial.recheck.remaining[0].result, 'contradicted');
});

test('可以按单条声明定位建议，已支持的声明不属于待改范围', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'stone-focus-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dict = 'fixtures/dictionary.json';
  const input = join(home, 'cases.jsonl');
  const row = pair('主石为翡翠，配石并未染色。', '主石为玉石。配石未见染色。', 'case-e');
  await writeFile(input, asLines([row]));
  const focused = JSON.parse(await runCli(
    ['rewrite', '--case', 'case-e', '--claim', 'c1', '--input', input, '--dictionary', dict])) as RewritePacket;
  assert.equal(focused.focus, 'c1');
  assert.equal(focused.items.length, 1);
  const edits = join(home, 'edits.json');
  await writeFile(edits, JSON.stringify({ caseId: 'case-e', packet: packetDigest(focused), select: ['r1'] }));
  const applied = JSON.parse(await runCli(
    ['apply', '--case', 'case-e', '--claim', 'c1', '--edits', edits, '--input', input, '--dictionary', dict]));
  assert.equal(applied.text.after, '主石为玉石，配石并未染色。');
  await assert.rejects(
    () => runCli(['rewrite', '--case', 'case-e', '--claim', 'c2', '--input', input, '--dictionary', dict]),
    /无需改写/);
  await assert.rejects(
    () => runCli(['rewrite', '--case', 'case-e', '--claim', 'c9', '--input', input, '--dictionary', dict]),
    /没有该声明/);
});
