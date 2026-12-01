// Print each Fiber node's CKB funding address + on-chain balance, so the
// operator can top them up (nodes pay commitment/settlement fees from their
// own key). ESM resolves imports relative to the script file (not cwd), so
// copy it next to the relay's node_modules to run it on the VPS:
//
//   cp /opt/fikey/deploy/node-addresses.mjs /opt/fikey/relay/
//   node /opt/fikey/relay/node-addresses.mjs
import { ccc } from "@ckb-ccc/core";

const client = new ccc.ClientPublicTestnet();

for (const [name, port] of [
  ["payer   (:8227)", 8227],
  ["receiver(:8237)", 8237],
]) {
  const res = await fetch(`http://127.0.0.1:${port}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "node_info", params: [] }),
  }).then((r) => r.json());
  const s = res.result.default_funding_lock_script;
  const script = ccc.Script.from({ codeHash: s.code_hash, hashType: s.hash_type, args: s.args });
  const address = ccc.Address.fromScript(script, client).toString();
  const balance = await client.getBalance([script]);
  console.log(`${name}  ${address}  balance: ${ccc.fixedPointToString(balance)} CKB`);
}
