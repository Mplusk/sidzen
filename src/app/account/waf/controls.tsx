"use client";

import { useEffect, useState, useTransition } from "react";
import { useFormStatus } from "react-dom";
import { useRouter } from "next/navigation";
import s from "./dashboard.module.css";

export function Refresh() {
  const router = useRouter();
  const [updating, start] = useTransition();
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") router.refresh();
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [router]);
  return <button type="button" className="button button--small button--outline" disabled={updating}
    aria-busy={updating} onClick={() => start(() => router.refresh())}>
    <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M21 4v6h-6M3 20v-6h6M4 9a8.5 8.5 0 0 1 14-3l3 4m-1 5a8.5 8.5 0 0 1-14 3l-3-4" />
    </svg>
    {updating ? "Обновляем…" : "Обновить"}
  </button>;
}

export type GeoPolicy = { denyCN: boolean; denyUA: boolean };
type Props = { policy: GeoPolicy; effective: GeoPolicy | null; result?: string; blocked?: Record<string, number> };
const encode = (p: GeoPolicy) => `${Number(p.denyCN)}${Number(p.denyUA)}`;
const countries = [["denyCN", "CN", "Китай"], ["denyUA", "UA", "Украина"]] as const;
const messages = new Map([
  ["invalid", "Не удалось прочитать параметры. Проверьте выбор и повторите."],
  ["rate", "Слишком много изменений. Повторите через минуту."],
  ["failed", "Не удалось сохранить настройки. Попробуйте ещё раз."],
  ["conflict", "Правила изменились в другом окне. Проверьте текущие настройки."],
]);

export function GeoControls({ policy, effective, result, blocked }: Props) {
  const { pending } = useFormStatus();
  const [draft, setDraft] = useState<{ base: string; next: GeoPolicy } | null>(null);
  const current = encode(policy);
  const selection = draft?.next ?? policy;
  const changed = encode(selection) !== current;
  if (draft && !changed) setDraft(null);
  // Never silently rebase an edit on a different policy during a background refresh.
  const conflict = changed && draft?.base !== current;
  const error = messages.get(conflict ? "conflict" : result ?? "");
  const waiting = effective && encode(effective) !== current;
  const hint = changed ? "Есть несохранённые изменения. Блокировка касается и входа в кабинет." : !effective ? "Применение не подтверждено." :
    waiting ? "Шлюз обновляет правила. Это займёт до двух минут." : result === "saved" ? "Правила применены." : "Изменения вступят в силу в течение двух минут.";
  return <>
    <input type="hidden" name="previous" value={changed ? draft?.base : current} />
    {countries.map(([field, code, name]) =>
      <label key={field} className={s.rule}>
        <span>
          <strong>{name}</strong>
          <small>{!effective ? "Статус неизвестен" : effective[field] ? "Сейчас закрыто" : "Сейчас открыто"}
            {blocked && <> · отказов&nbsp;{(blocked[code] ?? 0).toLocaleString("ru-RU")}</>}</small>
        </span>
        <input type="checkbox" role="switch" name={field} value="on" aria-label={`Блокировать · ${name}`}
          checked={selection[field]} disabled={pending || conflict} onChange={event => {
            const next = { ...selection, [field]: event.target.checked };
            setDraft(encode(next) === current ? null : { base: current, next });
          }} />
      </label>)}
    <div className={s.actions}>
      <button type="submit" className="button button--small" disabled={!changed || pending || conflict} aria-busy={pending}>
        {pending ? "Сохраняем…" : "Сохранить"}
      </button>
      {changed && <button type="button" className="button button--small button--outline" disabled={pending} onClick={() => setDraft(null)}>
        {conflict ? "Загрузить текущие" : "Отменить"}
      </button>}
    </div>
    {error ? <p className={s.error} role="alert">{error}</p> : <p className={s.hint} role="status">{hint}</p>}
  </>;
}
