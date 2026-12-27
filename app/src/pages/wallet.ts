/** Connect dialog and account panel. */
import { contractUrl, REPO } from "../config.ts";
import { esc, num, short, usd } from "../format.ts";
import { $, link } from "../ui.ts";
import { connect, disconnect, fund, onSession, session, type Method } from "../wallet/session.ts";
import { hasAgent } from "../wallet/types.ts";
import { readable } from "./trade.ts";

const dialog = () => $<HTMLDialogElement>("#dlg");
let waiting: ((connected: boolean) => void)[] = [];
let busy = false;
/** Closed only while the wallet kit shows its own window: an open modal dialog would block it. */
let aside = false;
function stepAside(on: boolean) {
  if (aside === on) return;
  aside = on;
  if (on) dialog().close();
  else dialog().showModal();
}

/** Open the dialog. Resolves once it closes: is a wallet connected? */
export function openWallet(): Promise<boolean> {
  if (!dialog().open) {
    if (session.wallet) drawAccount();
    else drawChoice();
    dialog().showModal();
  }
  return new Promise((resolve) => waiting.push(resolve));
}

const quiet = (id: string, text: string) => `<button class="btn ghost" data-do="${id}" style="box-shadow:none">${text}</button>`;
const failure = (text?: string) => (text ? `<p class="err" role="alert">${esc(text)}</p>` : "");

function drawChoice(error?: string) {
  $("#dlgBody").innerHTML =
    `<h3 id="dt" style="font-size:23px">Choose an account</h3><p class="mute" style="margin:8px 0 14px">This is testnet. You get 20 XLM and 100 test USDC, once a day. The test account opens in one click and stays in this browser; the AI agent needs a passkey.</p>${failure(error)}
<button class="btn" data-do="instant">Try it now with a test account</button>
<button class="btn ghost" data-do="create">Create an account with a passkey</button>
<button class="btn ghost" data-do="signin">I already have a passkey here</button>
<button class="btn ghost" data-do="classic">Varial (Freighter), xBull, Albedo or Lobstr</button>${quiet("close", "Cancel")}`;
}

function drawAccount(error?: string, note?: string) {
  const w = session.wallet!;
  const b = session.balances;
  $("#dlgBody").innerHTML =
    `<h3 id="dt" style="font-size:23px">Your account</h3><p class="addr mute" style="margin:8px 0 14px">${link(contractUrl(w.address), w.address)}</p>
<dl class="kv"><div><dt>USDC</dt><dd>${b ? usd(b.USDC) : "…"}</dd></div><div><dt>XLM</dt><dd>${b ? num(b.XLM) : "…"}</dd></div><div><dt>Network fees</dt><dd>paid for you</dd></div></dl>${failure(error)}${note ? `<p class="mute" role="status" style="margin-bottom:12px">${esc(note)}</p>` : ""}
<div id="second"></div><button class="btn" data-do="fund">Get test funds</button><button class="btn ghost" data-do="disconnect">Disconnect</button>${quiet("close", "Close")}`;
  void drawSecondKey();
}

const QUANTUM = `${REPO}/blob/main/docs/quantum.md`;
/** The quantum-safe key: only a passkey account can ask for two signatures. */
async function drawSecondKey() {
  const w = session.wallet;
  if (!hasAgent(w)) return;
  const on = await w.hasSecondKey().catch(() => null);
  const box = document.querySelector("#second");
  if (!box || on === null || session.wallet !== w) return;
  box.innerHTML = on
    ? `<p class="qk on"><b>Quantum-safe key on</b><span>Every signature of yours now needs two. ${link(QUANTUM, "What it covers")}</span><button class="lnk" data-do="unsecond">Remove it</button></p>`
    : `<p class="qk"><b>Quantum-safe key</b><span>A second signature that a quantum computer shouldn't be able to forge, from the same touch. If this passkey is lost, nobody can recover the account. ${link(QUANTUM, "How")}</span><button class="lnk" data-do="second">Add it</button></p>`;
}

function drawProgress(title: string) {
  $("#dlgBody").innerHTML =
    `<h3 id="dt" style="font-size:23px">${title}</h3><ul class="steps" id="steps" aria-live="polite"></ul>`;
  const done: string[] = [];
  return (text: string) => {
    if (done.at(-1) !== text) done.push(text);
    $("#steps").innerHTML = done.map((s, i) => `<li class="${i === done.length - 1 ? "now" : "ok"}">${esc(s)}</li>`).join("");
  };
}

async function run(
  title: string,
  work: (progress: (text: string) => void) => Promise<void>,
  onError: (text: string) => void,
  then: () => void,
) {
  busy = true;
  try {
    await work(drawProgress(title));
    then();
  } catch (e) {
    console.warn(e);
    onError(readable(e));
  } finally {
    busy = false;
  }
}

const TITLE: Record<Method, string> = {
  instant: "Opening your test account",
  create: "Creating your account",
  signin: "Signing in",
  classic: "Connecting your wallet",
};

export function mountWallet() {
  const d = dialog();
  const button = $("#connect");
  button.onclick = () => void openWallet();
  for (const b of document.querySelectorAll<HTMLElement>("[data-connect]")) b.onclick = () => void openWallet();
  onSession(() => {
    const { wallet, balances } = session;
    button.textContent = wallet ? (balances ? `${usd(balances.USDC)} USDC` : short(wallet.address)) : "Connect";
  });
  d.oncancel = (e) => {
    if (busy) e.preventDefault(); // a signature is on its way
  };
  d.onclose = () => {
    if (aside) return;
    waiting.forEach((resolve) => resolve(!!session.wallet));
    waiting = [];
  };
  d.onclick = (e) => {
    if (busy) return;
    const action = (e.target as Element).closest<HTMLElement>("[data-do]")?.dataset.do;
    if (e.target === d || action === "close") return d.close();
    if (action === "instant" || action === "create" || action === "signin" || action === "classic") {
      // connected but not funded (daily limit reached…): keep the account and say why
      const failed = (text: string) => (session.wallet ? drawAccount(text) : drawChoice(text));
      const connecting = (progress: (text: string) => void) =>
        connect(action, (text) => {
          stepAside(text === "Choose your wallet");
          progress(text);
        }).finally(() => stepAside(false));
      void run(TITLE[action], connecting, failed, () => d.close());
    }
    if (action === "fund")
      void run(
        "Getting test funds",
        (p) => fund(p),
        (text) => drawAccount(text),
        () => drawAccount(undefined, "Your test funds arrived."),
      );
    const w = session.wallet;
    if ((action === "second" || action === "unsecond") && hasAgent(w))
      void run(
        action === "second" ? "Adding your quantum-safe key" : "Removing your quantum-safe key",
        async (p) => void (action === "second" ? await w.addSecondKey(p) : await w.removeSecondKey(p)),
        (text) => drawAccount(text),
        () =>
          drawAccount(
            undefined,
            action === "second" ? "Your account now asks for both signatures." : "Your passkey signs alone again.",
          ),
      );
    if (action === "disconnect") void disconnect().then(() => d.close());
  };
}
