/** "Check us", on the Ledger page (proof.ts). Runs when asked: it is the visitor's check, not a decoration. */
import type { Check } from "../proof.ts";
import { esc } from "../format.ts";
import { live } from "../store.ts";
import { $, link, tell } from "../ui.ts";

type Row = { check: Check; ok?: boolean; found: string };

export function mountProof() {
  const button = $<HTMLButtonElement>("#pfgo");
  button.onclick = async () => {
    button.disabled = true;
    button.textContent = "Checking";
    const { checks } = await import("../proof.ts");
    const rows: Row[] = checks(Number(live.stats.locked_collateral.USDC ?? 0), live.fixings).map((check) => ({
      check,
      found: "Asking",
    }));
    const draw = () => {
      $("#pf").innerHTML = `<ul class="pf lay">${rows
        .map(
          (r) =>
            `<li><span class="pill ${r.ok ? "o" : ""}">${r.found === "Asking" ? "…" : r.ok === undefined ? "No answer" : r.ok ? "True" : "False"}</span><div><b>${esc(r.check.claim)}</b><small>${esc(r.found)}</small></div>${link(r.check.url, "See it")}</li>`,
        )
        .join("")}</ul>`;
    };
    draw();
    await Promise.all(
      rows.map(async (r) => {
        try {
          Object.assign(r, await r.check.run());
        } catch (e) {
          // a server that doesn't answer proves nothing, either way
          r.found = e instanceof Error ? e.message.slice(0, 90) : "It didn't answer";
        }
        draw();
      }),
    );
    const good = rows.filter((r) => r.ok).length;
    button.disabled = false;
    button.textContent = "Check again";
    $("#pfs").textContent = `${good} of ${rows.length} true`;
    tell(`${good} of ${rows.length} true.`);
  };
}
