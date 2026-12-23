import * as repo from "@sitesense/database";
import { requireSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { AddRuleForm } from "@/components/forms";
import { buttonClass, inputClass, PageHeader, Panel } from "@/components/ui";
import { deleteRuleAction, setAutonomyAction, setBudgetAction } from "../../actions";

export const metadata = { title: "Policies & budgets" };

const LEVELS = [
  { id: "observe", label: "Observe", desc: "Read-only monitoring. No action that changes anything outside SiteSense can run." },
  { id: "assist", label: "Assist", desc: "Agents propose; every state-changing action waits for a person." },
  { id: "autonomous", label: "Autonomous", desc: "Actions explicitly allowed by a rule below run without asking, within their risk limit." },
  { id: "research", label: "Research", desc: "Only isolated, sandboxed execution is allowed." },
];

export default async function PoliciesPage() {
  const s = await requireSession();
  const d = await db();
  const [rules, budgets] = await Promise.all([repo.policyRulesFor(d, s.workspace.id), repo.budgetsFor(d, s.workspace.id)]);
  const admin = s.can("policy.manage");
  return (
    <>
      <PageHeader title="Policies & budgets" description="Rules decide which actions may run without a person. The most specific rule wins; on a tie, deny beats approval beats allow. Agents can never edit these." />
      <Panel title="Workspace autonomy" className="mb-5">
        <form action={setAutonomyAction}>
          <fieldset disabled={!admin} className="grid gap-2 md:grid-cols-4">
            <legend className="sr-only">Autonomy level</legend>
            {LEVELS.map((l) => (
              <label key={l.id} className="flex cursor-pointer gap-2 rounded border border-line p-3 has-[:checked]:border-accent has-[:checked]:bg-accent/5">
                <input type="radio" name="autonomy" value={l.id} defaultChecked={s.workspace.autonomy === l.id} className="mt-0.5 accent-[var(--accent)]" />
                <span><span className="block font-medium">{l.label}</span><span className="text-[12px] text-muted">{l.desc}</span></span>
              </label>
            ))}
          </fieldset>
          {admin ? <button className={`${buttonClass.primary} mt-3`} type="submit">Save autonomy</button> : <p className="mt-2 text-[12px] text-muted">Only owners and admins can change this.</p>}
        </form>
      </Panel>

      <Panel title="Rules" className="mb-5">
        <div className="table-wrap mb-4">
          <table className="data">
            <thead><tr><th>Action type</th><th>Effect</th><th>Highest risk</th><th>Scope</th><th>Why</th><th><span className="sr-only">Remove</span></th></tr></thead>
            <tbody>
              {rules.map((r) => (
                <tr key={r.id}>
                  <td className="font-mono text-[12px]">{r.scope.actionType ?? "*"}</td>
                  <td>{r.effect.replace("_", " ")}</td>
                  <td>{r.maxRisk ?? "low"}</td>
                  <td className="text-muted">{r.scope.projectId ? "project" : "workspace"}{r.scope.integration ? `, ${r.scope.integration}` : ""}</td>
                  <td className="text-muted">{r.description ?? ""}</td>
                  <td className="text-right">{admin && <form action={deleteRuleAction}><input type="hidden" name="ruleId" value={r.id} /><button className={buttonClass.ghost} type="submit">Remove</button></form>}</td>
                </tr>
              ))}
              {!rules.length && <tr><td colSpan={6} className="text-muted">No rules: every agent action needs approval.</td></tr>}
            </tbody>
          </table>
        </div>
        {admin && <AddRuleForm />}
      </Panel>

      <Panel title="Resource budgets">
        <p className="mb-3 text-[13px] text-muted">Actions whose estimated cost exceeds the remaining budget are refused before they start. Usage resets each period.</p>
        <div className="table-wrap">
          <table className="data">
            <thead><tr><th>Resource</th><th>Used</th><th>Limit</th><th>Period</th><th><span className="sr-only">Change</span></th></tr></thead>
            <tbody>
              {budgets.map((b) => (
                <tr key={b.id}>
                  <td className="font-mono text-[12px]">{b.kind}</td>
                  <td className="tabular-nums">{b.used.toLocaleString()} {b.limit > 0 && <span className="text-muted">({Math.round((b.used / b.limit) * 100)}%)</span>}</td>
                  <td className="tabular-nums">{b.limit.toLocaleString()}{b.limit === 0 && <span className="ml-1 text-muted">(disabled)</span>}</td>
                  <td className="text-muted">per {b.period}, since {b.periodStart.toLocaleDateString()}</td>
                  <td>{admin && (
                    <form action={setBudgetAction} className="flex justify-end gap-1">
                      <input type="hidden" name="kind" value={b.kind} />
                      <label className="sr-only" htmlFor={`l-${b.kind}`}>New limit for {b.kind}</label>
                      <input id={`l-${b.kind}`} name="limit" type="number" min={0} defaultValue={b.limit} className={`${inputClass} w-28`} />
                      <button className={buttonClass.secondary} type="submit">Set</button>
                    </form>
                  )}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
    </>
  );
}
