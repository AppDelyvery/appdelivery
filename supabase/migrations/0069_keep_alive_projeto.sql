-- 0069 — keep-alive do projeto (anti-pausa por inatividade).
-- Contexto: o projeto ficou pausado comercialmente (sem operação desde 13/07) e vai voltar
-- à ativa. Projeto Supabase sem atividade pode ser pausado; cron interno de banco pode não
-- contar como "atividade de API". Este job bate 1x/dia em /api/health do próprio app, que
-- por sua vez lê a REST do Supabase — gera atividade na Vercel E no banco, sem segredo aqui
-- (a rota é pública e usa a anon key que já vive nas env vars da Vercel).
-- Custo: 1 requisição/dia. Reverter: select cron.unschedule('keep-alive-api');

select cron.unschedule('keep-alive-api')
where exists (select 1 from cron.job where jobname = 'keep-alive-api');

select cron.schedule(
  'keep-alive-api',
  '0 9 * * *',
  $$ select net.http_get(url := 'https://appdelivery-psi.vercel.app/api/health') $$
);
