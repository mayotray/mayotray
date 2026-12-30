import { createPlan } from "@mayotray/plan";
import { exportMspdi, importMspdi } from "@mayotray/plan/mspdi";

export const sample = `<?xml version="1.0" encoding="UTF-8"?>
<Project xmlns="http://schemas.microsoft.com/project">
  <Name>Release &amp; handoff</Name>
  <StartDate>2026-03-06T09:00:00</StartDate>
  <Tasks>
    <Task>
      <UID>0</UID><ID>0</ID><Name>Project</Name><OutlineLevel>0</OutlineLevel>
      <Duration>PT8H0M0S</Duration><Summary>1</Summary>
    </Task>
    <Task>
      <UID>12</UID><ID>1</ID><Name>Phase</Name><WBS>A</WBS><OutlineLevel>1</OutlineLevel>
      <Duration>PT8H0M0S</Duration><Summary>1</Summary>
    </Task>
    <Task>
      <UID>42</UID><ID>2</ID><Name>Build &#x1F528;</Name><WBS>A.1</WBS><OutlineNumber>1.1</OutlineNumber>
      <OutlineLevel>2</OutlineLevel><Start>2026-03-06T09:00:00</Start><Finish>2026-03-06T17:00:00</Finish>
      <Duration>PT7H59M60S</Duration><Milestone>0</Milestone><PercentComplete>25</PercentComplete>
      <Notes><![CDATA[check <&>]]>&#13;&#10;ship</Notes>
      <Baseline><Number>0</Number><Start>2026-03-06T09:00:00</Start><Duration>PT6H</Duration></Baseline>
    </Task>
    <Task>
      <UID>7</UID><ID>3</ID><Name>Ship</Name><OutlineLevel>1</OutlineLevel>
      <Duration>PT0H0M0S</Duration><Milestone>1</Milestone>
      <PredecessorLink><PredecessorUID>42</PredecessorUID><Type>1</Type><LinkLag>600</LinkLag><LagFormat>5</LagFormat></PredecessorLink>
    </Task>
  </Tasks>
</Project>`;

export function replay(wasm: WebAssembly.Module) {
  const plan = createPlan({ wasm });
  const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
  const imported = importMspdi(sample);
  const { state: empty } = plan.init({ ctx, calendar: imported.project.calendar });
  const { state, diff } = plan.apply({ state: empty, ctx, baseTx: empty.tx, edits: imported.edits });
  const exported = exportMspdi(imported.project);
  return { imported, exported, state, diff, schedule: plan.schedule({ state }), validation: plan.validate({ state }) };
}
