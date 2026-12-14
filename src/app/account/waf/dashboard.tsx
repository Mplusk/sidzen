import type { SecurityStats, SecurityStatsResult } from "@/lib/security-stats";
import { GeoControls, Refresh, type GeoPolicy } from "./controls";
import s from "./dashboard.module.css";

type Props = {
  snapshot: SecurityStatsResult;
  policy: GeoPolicy;
  result?: string;
  save: (form: FormData) => Promise<void>;
};

const number = new Intl.NumberFormat("ru-RU").format;
const percent = new Intl.NumberFormat("ru-RU", { style: "percent", maximumFractionDigits: 2 }).format;
const time = new Intl.DateTimeFormat("ru-RU", { timeZone: "Europe/Moscow", timeStyle: "short" }).format;
const timestamp = new Intl.DateTimeFormat("ru-RU", { timeZone: "Europe/Moscow", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format;
const regions = new Intl.DisplayNames(["ru"], { type: "region" });
const groups = {
  catalog: "Каталог", search: "Поиск", auth: "Авторизация", cart: "Корзина и оформление", api: "Прочие API",
  dynamic: "Другие страницы", maps: "Карты", pickup: "Пункты выдачи", images: "Изображения", static: "Статика",
};

function Traffic({ history = [] }: Pick<SecurityStats, "history">) {
  if (history.length < 2) return <p className={s.empty}>Для графика нужны два замера. Шлюз обновляет статистику раз в минуту.</p>;
  const intervals = history.slice(1).map((current, i) => {
    const previous = history[i];
    const seconds = (Date.parse(current.at) - Date.parse(previous.at)) / 1000;
    const requests = current.requests - previous.requests;
    const denied = current.denied - previous.denied;
    return { at: current.at, requests, denied, seconds, rate: requests * 60 / seconds };
  });
  if (intervals.some(i => i.seconds <= 0 || i.requests < 0 || i.denied < 0)) return <p className={s.empty}>История замеров неполная.</p>;
  const peak = Math.ceil(Math.max(1, ...intervals.map(i => i.rate)));
  const last = intervals[intervals.length - 1];
  return <>
    <p className={s.hint}>За последние {last.seconds} с · всего {number(last.requests)} · отклонено {number(last.denied)}</p>
    <figure className={s.plot}>
      <figcaption className={s.split}>
        <span>Запросы в минуту</span>
        <span className={s.legend}>Из них отклонено</span>
      </figcaption>
      <div className={s.chart}>
        <div className={s.axis}><span>{number(peak)}</span><span>0</span></div>
        <div className={s.bars}>
          {intervals.map(({ at, seconds, requests, denied, rate }) =>
            <div key={at} style={{ flex: seconds }} title={`${time(Date.parse(at))} МСК · всего ${number(requests)} · отклонено ${number(denied)}`}>
              <span style={{ height: `${100 * rate / peak}%` }}>
                <span style={{ height: `${requests ? 100 * Math.min(1, denied / requests) : 0}%` }} />
              </span>
            </div>)}
        </div>
        <div className={s.split}><span>{time(Date.parse(history[0].at))}</span><span>МСК</span><span>{time(Date.parse(last.at))}</span></div>
      </div>
    </figure>
  </>;
}

function Geography({ geo }: Pick<SecurityStats, "geo">) {
  if (!geo?.database) return <p className={s.empty}>Нет данных о странах. Ожидается загрузка базы GeoIP.</p>;
  const rows = Object.entries(geo.requestsByCountry).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  const total = rows.reduce((sum, [, count]) => sum + count, 0);
  if (!total) return <p className={s.empty}>Шлюз ещё не получил запросов.</p>;
  const render = ([code, count]: [string, number]) => <div key={code} className={s.country}>
    <div><strong>{code === "ZZ" ? "Страна неизвестна" : regions.of(code)}</strong>
      <div className={s.track}><span style={{ width: `${100 * count / total}%` }} /></div>
    </div>
    <div>{number(count)}<small>{percent(count / total)}</small></div>
    <div>{number(geo.blockedByCountry[code] ?? 0)}</div>
  </div>;
  return <div className={s.countries}>
    <div className={s.country}><span>Страна</span><span>Запросы</span><span>Отказы GeoIP</span></div>
    {rows.slice(0, 5).map(render)}
    {rows.length > 5 && <details><summary>Остальные страны ({rows.length - 5})</summary>{rows.slice(5).map(render)}</details>}
  </div>;
}

function Breakdown({ data }: { data: SecurityStats }) {
  return <section className={s.panel}>
    <h2>Причины отказов</h2>
    <dl className={s.list}>
      <div><dt>Правила CrowdSec</dt><dd>{number(data.blocked)}</dd></div>
      <div className={s.hint}><dt>в том числе OWASP CRS</dt><dd>{number(data.crsBlocked)}</dd></div>
      <div><dt>Страны GeoIP</dt><dd>{data.geo ? number(data.geo.blocked) : "—"}</dd></div>
      <div><dt>Антисканер</dt><dd>{number(data.scannerDenied)}</dd></div>
      <div><dt>Превышение лимита</dt><dd>{number(data.rateLimited)}</dd></div>
    </dl>
    <details><summary>Ограничения по разделам</summary>
      <dl className={s.list}>{Object.entries(groups).map(([key, title]) =>
        <div key={key}><dt>{title}</dt><dd>{number(data.rateByGroup[key] ?? 0)}</dd></div>)}</dl>
    </details>
    <details><summary>Диагностика шлюза</summary>
      <dl className={s.list}>
        <div><dt>Сигналы сканирования</dt><dd>{number(data.scannerSignals)}</dd></div>
        <div><dt>Совпадения CRS без блокировки</dt><dd>{number(data.crsObserved)}</dd></div>
        <div><dt>Ошибки фильтра</dt><dd>{number(data.engineErrors)}</dd></div>
        <div><dt>Тайм-ауты</dt><dd>{number(data.timeouts)}</dd></div>
        <div><dt>Перегрузки</dt><dd>{number(data.saturated)}</dd></div>
      </dl>
    </details>
  </section>;
}

export default function WafDashboard({ snapshot, policy, result, save }: Props) {
  const { status, data } = snapshot;
  const stats = status === "ok" ? data : null;
  const denied = stats ? stats.blocked + stats.rateLimited + stats.scannerDenied + (stats.geo?.blocked ?? 0) : 0;
  const geo = stats?.geo;
  const enforcing = stats?.mode === "enforce";
  const effective = geo?.database && geo.policyReady && enforcing ? { denyCN: geo.denyCN, denyUA: geo.denyUA } : null;
  return <div className={s.dashboard}>
    <header className={s.split}>
      <div>
        <div className={s.title}>
          <h1>Защита сайта</h1>
          <span className={s.status} data-active={enforcing}>{stats ? (enforcing ? "WAF блокирует" : "WAF наблюдает") : "Нет свежих данных"}</span>
        </div>
        {stats && <p className={s.hint}>OWASP CRS · {enforcing && stats.crs === "enforce" ? "Блокировка" : enforcing && stats.crs === "canary" ? "Блокировка для 10% IP" : "Наблюдение"}</p>}
      </div>
      <div className={s.refresh}>
        {data && <time className={s.hint} dateTime={data.updatedAt}>{timestamp(Date.parse(data.updatedAt))} МСК</time>}
        <Refresh />
      </div>
    </header>
    {status !== "ok" && <p className="notice" role="alert">{{
      offline: "Шлюз или фильтр недоступен. Нельзя подтвердить, какие правила действуют.",
      stale: "Снимок старше трёх минут. Проверьте службу сбора статистики.",
      unavailable: "Нет связи со службой статистики. Состояние защиты неизвестно.",
    }[status]}</p>}
    {stats && <section className={s.panel} aria-label="Сводка с запуска шлюза">
      <dl className={s.totals}>
        <div><dt>Все запросы</dt><dd>{number(stats.requests)}</dd></div>
        <div><dt>Отклонено</dt><dd>{number(denied)}</dd></div>
        <div><dt>Доля отказов</dt><dd>{stats.requests ? percent(denied / stats.requests) : "—"}</dd></div>
        <div><dt>Блокировки IP</dt><dd>{number(stats.scannerBans)}</dd></div>
      </dl>
      <p className={s.hint}>Счётчики с запуска шлюза · {timestamp(Date.parse(stats.updatedAt) - stats.uptimeSeconds * 1000)} МСК</p>
    </section>}
    <div className={s.grid}>
      <section className={s.panel}>
        <h2>Блокировка по странам</h2>
        <p className={s.hint}>По IP-адресу посетителя. При использовании VPN страна может определиться неверно.</p>
        <form action={save}>
          <GeoControls policy={policy} effective={effective} result={result}
            blocked={geo?.database ? geo.blockedByCountry : undefined} />
        </form>
        {stats && !effective && <p className="notice">{!enforcing ? "В режиме наблюдения шлюз не блокирует запросы." :
          !geo?.database ? "База GeoIP недоступна. Ограничения по странам не действуют." : "Шлюз ещё не подтвердил настройки."}</p>}
      </section>
      {stats && <>
        <section className={s.panel}><h2>Динамика трафика</h2><Traffic history={stats.history} /></section>
        <section className={s.panel}><h2>География запросов</h2><Geography geo={geo} /></section>
        <Breakdown data={stats} />
      </>}
    </div>
    <footer className={s.hint}>
      {geo?.database && <>База GeoIP · {geo.database} · </>}
      <a href="https://db-ip.com" rel="noreferrer" target="_blank">IP Geolocation by DB-IP</a> · <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noreferrer">CC BY 4.0</a>
    </footer>
  </div>;
}
