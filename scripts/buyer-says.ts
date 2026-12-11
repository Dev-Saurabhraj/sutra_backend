// Demo CLI: send a WhatsApp message as a buyer, through the real webhook (same path Meta uses).
//   npm run buyer -- "Need 500 cotton sarees by 30 Dec"            (as Kaveri Boutique, +919700000001)
//   npm run buyer -- --from +919700000002 "paid, UTR 412345678901"
const args = process.argv.slice(2);
const at = args.indexOf("--from");
const from = at >= 0 ? args.splice(at, 2)[1]! : "+919700000001";
const text = args.join(" ").trim();
if (!text) {
  console.error('Usage: npm run buyer -- [--from +91…] "message"');
  process.exit(1);
}
const base = process.env.SUTRA_API ?? `http://localhost:${process.env.PORT ?? 4000}`;
const payload = { entry: [{ changes: [{ value: { messages: [{ from: from.replace(/^\+/, ""), type: "text", text: { body: text } }] } }] }] };
const res = await fetch(`${base}/api/v1/webhooks/whatsapp`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
console.log(res.ok ? `📱 ${from}: "${text}" → sent to Sutra (${res.status})` : `Failed: ${res.status} ${await res.text()}`);
