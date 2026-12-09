import { useNavigate, useSearchParams } from "react-router";
import type { ActivityLedgerDto } from "@shared/api-contracts";
import { NavButton } from "@/components/NavButton";
import { Section, SectionLink } from "@/components/Section";
import { cn } from "@/lib/utils";
import { formatCount, formatTokenCount, modelLogsParams, shortModelName } from "../activity-model";
import { LEDGER_COPY, roleLabel } from "../ledger-copy";
import { formatUsd, ledgerMoneyLabel } from "../money";
import { logsQuery } from "../useActivityFilters";
import type { SummaryModelFilter } from "../useActivitySummary";

const HEAD = "label-micro px-2 @min-[28rem]:px-3 py-2 font-normal text-chrome whitespace-nowrap";

/** Agent usage breakdown: Tokens (in · out), proportional Share bar (with amber
 *  cache-expired slice when priced), Spend, Expired, and Calls. */
export function AgentsSection({
  ledger,
  estimated,
  day = null,
  modelFilter = null,
  embedded = false
}: {
  ledger: ActivityLedgerDto;
  estimated: boolean;
  day?: string | null;
  modelFilter?: SummaryModelFilter | null;
  /** When true, renders only the table body (caller provides the Section panel). */
  embedded?: boolean;
}) {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  if (ledger.agents.length === 0) return null;

  const scopeParams: Record<string, string> = {
    ...modelLogsParams(modelFilter),
    ...(day ? { day } : {})
  };

  const sorted = [...ledger.agents].sort((a, b) => {
    const tokDiff = (b.inputTokens + b.outputTokens) - (a.inputTokens + a.outputTokens);
    if (tokDiff !== 0) return tokDiff;
    return b.spendMicros - a.spendMicros || b.calls - a.calls || (a.role < b.role ? -1 : a.role > b.role ? 1 : 0);
  });

  const byTokens = sorted.some((a) => a.inputTokens + a.outputTokens > 0);
  const peak = Math.max(1, ...sorted.map((a) => (byTokens ? a.inputTokens + a.outputTokens : a.spendMicros > 0 ? a.spendMicros : a.calls)));

  const content = (
    <div className="@container">
      <table data-slot="activity-agents-table" className="w-full table-fixed border-collapse text-xs">
          <thead>
            <tr>
              <th className={`${HEAD} w-[38%] pl-3.5 text-left @min-[22rem]:w-[28%] @min-[40rem]:w-[22%]`}>Agent</th>
              <th className={`${HEAD} w-[30%] text-right @min-[22rem]:w-[22%] @min-[40rem]:w-[24%]`}>Tokens</th>
              <th className={`${HEAD} w-28 text-right @max-[40rem]:hidden`}>Share</th>
              <th className={`${HEAD} w-[32%] pr-3.5 text-right @min-[22rem]:w-[25%] @min-[22rem]:pr-2 @min-[28rem]:pr-3 @min-[40rem]:w-auto`}>Spend</th>
              <th className={`${HEAD} text-right @max-[22rem]:hidden @min-[22rem]:w-[25%] @min-[22rem]:pr-3.5 @min-[40rem]:w-auto @min-[54rem]:pr-3`}>Expired</th>
              <th className={`${HEAD} pr-3.5 text-right @max-[54rem]:hidden`}>Calls</th>
            </tr>
          </thead>
          <tbody className="num">
            {sorted.map((agent) => {
              const totalTokens = agent.inputTokens + agent.outputTokens;
              const weight = byTokens ? totalTokens : agent.spendMicros > 0 ? agent.spendMicros : agent.calls;
              const barTotalPct = (weight / peak) * 100;
              const expiredPct = agent.spendMicros > 0 && agent.expiredExtraMicros > 0
                ? Math.min(barTotalPct, (Math.min(agent.expiredExtraMicros, agent.spendMicros) / agent.spendMicros) * barTotalPct)
                : 0;
              const restPct = Math.max(0, barTotalPct - expiredPct);
              const expiredText = agent.expiredExtraMicros > 0
                ? formatUsd(agent.expiredExtraMicros, estimated)
                : agent.expiredCalls > 0
                  ? `${formatCount(agent.expiredCalls)} ${agent.expiredCalls === 1 ? "call" : "calls"}`
                  : "—";
              const hasExpired = expiredText !== "—";
              const href = `/activity?${logsQuery(searchParams, { ...scopeParams, agent: agent.role })}`;

              return (
                <tr
                  key={agent.role}
                  data-agent-row={agent.role}
                  onClick={(event) => {
                    if ((event.target as HTMLElement).closest("a, button")) return;
                    void navigate(href);
                  }}
                  className="cursor-pointer border-t border-border-soft transition-colors hover:bg-sel"
                >
                  <td className="py-2.5 pl-3.5 pr-2 @min-[28rem]:pr-3 align-middle">
                    <NavButton
                      to={href}
                      className="hit relative block w-full truncate font-medium text-foreground hover:text-muted-foreground pointer-coarse:flex pointer-coarse:min-h-[45px] pointer-coarse:items-center"
                    >
                      {roleLabel(agent.role)}
                    </NavButton>
                  </td>
                  <td className="px-2 @min-[28rem]:px-3 py-2.5 text-right align-middle whitespace-nowrap">
                    <div className="font-medium text-foreground">{formatTokenCount(totalTokens)}</div>
                    <div className="truncate text-2xs text-faint @max-[40rem]:hidden">
                      {formatTokenCount(agent.inputTokens)} in · {formatTokenCount(agent.outputTokens)} out
                    </div>
                  </td>
                  <td className="px-3 py-2.5 align-middle @max-[40rem]:hidden">
                    <span className="ml-auto flex h-1.5 w-full overflow-hidden rounded-full bg-sel">
                      {expiredPct > 0 && <span className="bg-amber" style={{ width: `${expiredPct.toFixed(1)}%` }} />}
                      <span
                        className="bg-faint"
                        style={{ width: `${restPct.toFixed(1)}%`, minWidth: weight > 0 && restPct > 0 ? "2px" : undefined }}
                      />
                    </span>
                  </td>
                  <td className={cn("pl-2 pr-3.5 @min-[22rem]:pr-2 @min-[28rem]:px-3 py-2.5 text-right align-middle whitespace-nowrap", agent.money === "included" ? "text-faint" : "text-foreground")}>
                    <div>{ledgerMoneyLabel(agent.spendMicros, agent.money, estimated)}</div>
                    {hasExpired && (
                      <div className="truncate text-2xs text-amber @min-[22rem]:hidden">{expiredText} exp</div>
                    )}
                  </td>
                  <td className={cn("pl-2 pr-3.5 @min-[28rem]:pl-3 @min-[54rem]:pr-3 py-2.5 text-right align-middle whitespace-nowrap @max-[22rem]:hidden", hasExpired ? "text-amber" : "text-faint")}>
                    {expiredText}
                  </td>
                  <td className="py-2.5 pl-3 pr-3.5 text-right align-middle text-muted-foreground @max-[54rem]:hidden">
                    {formatCount(agent.calls)}
                  </td>
                </tr>
              );
            })}
        </tbody>
      </table>
    </div>
  );

  if (embedded) return content;

  return (
    <Section
      title={LEDGER_COPY.byAgent}
      meta={modelFilter ? shortModelName(modelFilter.model) : "Across all models"}
      trailing={<SectionLink to={`/activity?${logsQuery(searchParams, scopeParams)}`}>{LEDGER_COPY.openLogs}</SectionLink>}
    >
      {content}
    </Section>
  );
}
