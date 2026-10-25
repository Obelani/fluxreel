-- ============================================================
-- Painel admin: ajuste manual de créditos e exclusão total de usuário.
-- Só service_role (api/admin.js) executa; o ledger continua append-only
-- pra todo o resto — admin_delete_user é a única exceção, e desliga o
-- trigger de DELETE só dentro da própria transação (se algo falhar, o
-- rollback religa tudo).
-- ============================================================
create or replace function public.admin_adjust_credits(
  p_user_id uuid,
  p_delta int,
  p_reason text,
  p_event_id text
)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  new_balance int;
begin
  insert into public.credit_ledger (user_id, delta, reason, stripe_event_id)
  values (p_user_id, p_delta, p_reason, p_event_id);

  insert into public.credit_balances (user_id, credits, updated_at)
  values (p_user_id, greatest(0, p_delta), now())
  on conflict (user_id) do update
    set credits = greatest(0, public.credit_balances.credits + p_delta),
        updated_at = now()
  returning credits into new_balance;

  return new_balance;
end;
$$;

revoke all on function public.admin_adjust_credits(uuid, int, text, text) from public, anon, authenticated;
grant execute on function public.admin_adjust_credits(uuid, int, text, text) to service_role;

create or replace function public.admin_delete_user(p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = public, auth
as $$
begin
  alter table public.credit_ledger disable trigger credit_ledger_no_delete;
  delete from auth.users where id = p_user_id;
  alter table public.credit_ledger enable trigger credit_ledger_no_delete;
end;
$$;

revoke all on function public.admin_delete_user(uuid) from public, anon, authenticated;
grant execute on function public.admin_delete_user(uuid) to service_role;
