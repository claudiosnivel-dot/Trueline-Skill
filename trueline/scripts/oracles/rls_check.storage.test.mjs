// rls_check.storage.test.mjs — unit test del ramo storage NUOVO (RLS005_PUBLIC_BUCKET).
// Verifica su FATTI (L-COL-002): l'oracolo rls_check, eseguito su una migration con
// policy su storage.objects, emette RLS005 SOLO quando il predicato e' privo di un
// token di isolamento owner-scoped. Anti-regressione: lo scope public non e' toccato.
// Solo built-in; temp pid-named sotto eval/.tmp-storage-oracle-<pid> (gitignorata).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..', '..', '..');
const RLS_CHECK = resolve(ROOT, 'trueline', 'scripts', 'oracles', 'rls_check.mjs');
const TMP = join(ROOT, 'eval', `.tmp-storage-oracle-${process.pid}`);

function fresh() { rmSync(TMP, { recursive: true, force: true }); mkdirSync(TMP, { recursive: true }); }

// Scrive un'unica migration .sql nella temp e ritorna i finding NATIVI di rls_check.
function runOnSql(sql) {
  fresh();
  writeFileSync(join(TMP, 'migration.sql'), sql);
  const r = spawnSync(process.execPath, [RLS_CHECK, TMP], {
    cwd: TMP, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  let j = null;
  try { j = JSON.parse((r.stdout || '').trim()); } catch { /* gestito sotto */ }
  assert.ok(j && Array.isArray(j.findings), `rls_check non ha prodotto JSON (exit=${r.status}): ${r.stderr}`);
  return j.findings;
}

const countRls005 = (findings) => findings.filter((f) => f.control_id === 'RLS005_PUBLIC_BUCKET').length;

test('storage USING (true) -> 1 finding RLS005_PUBLIC_BUCKET', () => {
  const findings = runOnSql(
    'CREATE POLICY "public_read" ON storage.objects FOR SELECT USING (true);\n',
  );
  assert.equal(countRls005(findings), 1, 'policy storage pubblica -> esattamente 1 RLS005');
});

test('storage USING (owner = auth.uid()) -> 0 finding RLS005 (owner-scoped)', () => {
  const findings = runOnSql(
    'CREATE POLICY "own_objects" ON storage.objects FOR ALL USING (owner = auth.uid());\n',
  );
  assert.equal(countRls005(findings), 0, 'predicato owner = auth.uid() -> nessun RLS005');
});

test('storage USING ((storage.foldername(name))[1] = auth.uid()::text) -> 0 finding RLS005', () => {
  const findings = runOnSql(
    'CREATE POLICY "per_user_folder" ON storage.objects FOR SELECT '
    + 'USING ((storage.foldername(name))[1] = auth.uid()::text);\n',
  );
  assert.equal(countRls005(findings), 0, 'predicato storage.foldername/auth.uid() -> nessun RLS005');
});

test('anti-regressione: migration public (RLS003) -> conteggi public invariati, 0 RLS005', () => {
  const findings = runOnSql(
    'CREATE TABLE public.documents (id uuid PRIMARY KEY, owner_id uuid);\n'
    + 'ALTER TABLE public.documents ENABLE ROW LEVEL SECURITY;\n'
    + 'CREATE POLICY documents_all ON public.documents FOR ALL USING (true);\n',
  );
  // Il ramo storage NON tocca lo scope public: la USING(true) su public.documents
  // resta un RLS003 (comportamento storico), e NON deve diventare un RLS005.
  const rls003 = findings.filter((f) => f.control_id === 'RLS003_PERMISSIVE_TRUE').length;
  assert.equal(rls003, 1, 'public.documents USING(true) -> 1 RLS003 (invariato)');
  assert.equal(countRls005(findings), 0, 'nessun RLS005 sullo scope public (additivita\' rispettata)');
});

// --- Policy AS RESTRICTIVE (falso positivo dal gestionale agenti, migrazione 0700) ---
// Una policy restrittiva si combina in AND con le permissive: puo' solo togliere
// accesso, mai concederlo. Le regole che deducono "accesso concesso" (RLS003,
// RLS004, RLS005) non devono leggerla come apertura.
const countRule = (findings, id) => findings.filter((f) => f.control_id === id).length;

test('storage AS RESTRICTIVE senza token di isolamento -> 0 RLS005 (testo della migrazione 0700)', () => {
  const findings = runOnSql(
    'create policy objects_utente_attivo on storage.objects as restrictive for all to authenticated\n'
    + '  using ((select public.utente_attivo())) with check ((select public.utente_attivo()));\n',
  );
  assert.equal(countRls005(findings), 0, 'policy restrittiva -> non apre il bucket');
});

test('storage AS RESTRICTIVE maiuscolo, su piu righe, FOR SELECT -> 0 RLS005', () => {
  const findings = runOnSql(
    'CREATE POLICY "solo_attivi"\n  ON storage.objects\n  AS\n    RESTRICTIVE\n  FOR SELECT\n'
    + '  TO authenticated\n  USING ((SELECT public.utente_attivo()));\n',
  );
  assert.equal(countRls005(findings), 0, 'AS RESTRICTIVE in qualunque forma -> nessun RLS005');
});

test('storage stessa policy SENZA as restrictive -> 1 RLS005 (regola non spenta)', () => {
  const findings = runOnSql(
    'create policy objects_utente_attivo on storage.objects for all to authenticated\n'
    + '  using ((select public.utente_attivo())) with check ((select public.utente_attivo()));\n',
  );
  assert.equal(countRls005(findings), 1, 'permissiva senza isolamento -> 1 RLS005');
});

test('storage AS PERMISSIVE esplicito senza isolamento -> 1 RLS005', () => {
  const findings = runOnSql(
    'CREATE POLICY p ON storage.objects AS PERMISSIVE FOR SELECT USING (bucket_id = \'foto\');\n',
  );
  assert.equal(countRls005(findings), 1, 'AS PERMISSIVE e\' il default: resta un RLS005');
});

test('restrictive nel predicato (non nella clausola AS) non vale come policy restrittiva', () => {
  const findings = runOnSql(
    'CREATE POLICY p ON storage.objects FOR SELECT USING (bucket_id = \'as restrictive\');\n',
  );
  assert.equal(countRls005(findings), 1, 'la parola dentro USING non cambia la natura della policy');
});

test('tabella multi-tenant: policy AS RESTRICTIVE senza tenant -> 0 RLS004, la permissiva resta valutata', () => {
  const findings = runOnSql(
    'CREATE TABLE public.clienti (id uuid PRIMARY KEY, owner_id uuid);\n'
    + 'ALTER TABLE public.clienti ENABLE ROW LEVEL SECURITY;\n'
    + 'CREATE POLICY clienti_own ON public.clienti FOR ALL USING (owner_id = auth.uid());\n'
    + 'create policy clienti_utente_attivo on public.clienti as restrictive for all to authenticated\n'
    + '  using ((select public.utente_attivo())) with check ((select public.utente_attivo()));\n',
  );
  assert.equal(countRule(findings, 'RLS004_MISSING_TENANT_PREDICATE'), 0, 'restrittiva -> nessun RLS004');
  assert.equal(countRule(findings, 'RLS003_PERMISSIVE_TRUE'), 0);
});

test('tabella multi-tenant: policy permissiva senza tenant -> 1 RLS004 (regola non spenta)', () => {
  const findings = runOnSql(
    'CREATE TABLE public.clienti (id uuid PRIMARY KEY, owner_id uuid);\n'
    + 'ALTER TABLE public.clienti ENABLE ROW LEVEL SECURITY;\n'
    + 'create policy clienti_utente_attivo on public.clienti for all to authenticated\n'
    + '  using ((select public.utente_attivo()));\n',
  );
  assert.equal(countRule(findings, 'RLS004_MISSING_TENANT_PREDICATE'), 1, 'permissiva -> 1 RLS004');
});

test('tabella: AS RESTRICTIVE USING (true) -> 0 RLS003 (una restrittiva vera non apre nulla)', () => {
  const findings = runOnSql(
    'CREATE TABLE public.documents (id uuid PRIMARY KEY, owner_id uuid);\n'
    + 'ALTER TABLE public.documents ENABLE ROW LEVEL SECURITY;\n'
    + 'CREATE POLICY documents_own ON public.documents FOR ALL USING (owner_id = auth.uid());\n'
    + 'CREATE POLICY documents_noop ON public.documents AS RESTRICTIVE FOR ALL USING (true);\n',
  );
  assert.equal(countRule(findings, 'RLS003_PERMISSIVE_TRUE'), 0, 'restrittiva true -> nessun RLS003');
});

test.after(() => { rmSync(TMP, { recursive: true, force: true }); });
