import { AuditLog } from './node/src/audit.mjs';
const [file, sessionId] = process.argv.slice(2);
const audit = new AuditLog({ file, fsync: false, maxEvents: 100000 });
try {
  const result = audit.verify({ full: true, ...(sessionId ? { sessionId } : {}) });
  const summary = {
    file, sessionId: sessionId || null, ok: result.ok, reason: result.reason || null,
    count: result.count ?? result.verifiedEvents ?? null, lastSeq: result.lastSeq ?? null,
    gaps: result.gaps ?? [], complete: result.complete ?? null,
    session: result.session ? {
      ok: result.session.ok, reason: result.session.reason || null,
      sessionId: result.session.sessionId, count: result.session.count,
      firstSeq: result.session.firstSeq, lastSeq: result.session.lastSeq,
      sessionSeq: result.session.sessionSeq, head: result.session.head,
      mode: result.session.mode, legacy: result.session.legacy,
      legacyEvents: result.session.legacyEvents, anchoredEvents: result.session.anchoredEvents,
      complete: result.session.complete, source: result.session.source
    } : null
  };
  console.log(JSON.stringify(summary, null, 2));
  process.exitCode = result.ok && (!sessionId || result.session?.ok) ? 0 : 1;
} finally {
  audit.close?.();
}
