// Checks that every catalog link answers with a real file. Reads only the first bytes; saves nothing.
//   deno run -A npm:tsx scripts/check-doc-links.ts
import { INITIAL_MULTI_STATE_DOCUMENTS as docs } from '../src/data/stateRegistry';

async function check(url: string): Promise<string> {
  try {
    const r = await fetch(url, { headers: { Range: 'bytes=0-1023' }, signal: AbortSignal.timeout(20000) });
    const reader = r.body?.getReader();
    const first = reader ? (await reader.read()).value : undefined;
    await reader?.cancel();
    if (!r.ok) return `HTTP ${r.status}`;
    const isPdf = new TextDecoder('latin1').decode(first ?? new Uint8Array()).includes('%PDF-');
    const size = r.headers.get('content-range')?.split('/')[1] ?? r.headers.get('content-length') ?? '?';
    return isPdf ? `OK ${size} bytes${r.redirected ? ' -> ' + r.url : ''}` : `NOT A PDF (${r.headers.get('content-type')})${r.redirected ? ' -> ' + r.url : ''}`;
  } catch (e: any) {
    return `NO ANSWER (${e?.cause?.code ?? e?.cause?.message ?? e?.message})`;
  }
}

// one request at a time per host, hosts in parallel
const byHost = new Map<string, typeof docs>();
for (const d of docs) { const h = new URL(d.officialUrl).host; byHost.set(h, [...(byHost.get(h) ?? []), d]); }
let bad = 0;
await Promise.all([...byHost.values()].map(async (list) => {
  for (const d of list) {
    const result = await check(d.officialUrl);
    if (!result.startsWith('OK')) bad++;
    console.log(`${d.stateCode}\t${result}\t${d.officialUrl}`);
  }
}));
console.log(`${docs.length - bad} of ${docs.length} links lead to a PDF.`);
process.exitCode = bad ? 1 : 0;
