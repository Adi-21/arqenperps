// DEVNET ONLY: hand the devnet setup to the production agents service's keys (all KMS-backed).
//   - the program's keeper → KEEPER (posts prices)            [signed by the devnet admin]
//   - the test USDC mint authority → RELAYER (page faucet)     [signed by the current mint authority]
//   - fund RELAYER and KEEPER with devnet SOL                  [from the payer]
// Usage: RELAYER=<addr> KEEPER=<addr> npx tsx scripts/devnet-agents-handover.ts   (add DRY=1 to only print)
// Env: ADMIN (~/.config/solana/id.json), MINT_AUTHORITY (~/.config/arqen-maker/devnet/sponsor.json),
//      PAYER (= ADMIN), FUND_RELAYER_SOL (2), FUND_KEEPER_SOL (1), FAUCET_MINT (7xkU…)
import { Connection, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { homedir } from "node:os";
import { loadKeypair, send } from "../src/keeper/chain";
import { fetchOne, ix, pda, type Config } from "../src/sdk";

const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const home = homedir();
const conn = new Connection(process.env.RPC_URL ?? "https://api.devnet.solana.com", "confirmed");
if ((await conn.getGenesisHash()) !== DEVNET_GENESIS) throw new Error("not devnet: refusing");
const relayer = new PublicKey(process.env.RELAYER ?? "");
const keeper = new PublicKey(process.env.KEEPER ?? "");
if (relayer.equals(keeper)) throw new Error("RELAYER and KEEPER must differ");
const admin = loadKeypair(process.env.ADMIN ?? `${home}/.config/solana/id.json`);
const mintAuth = loadKeypair(process.env.MINT_AUTHORITY ?? `${home}/.config/arqen-maker/devnet/sponsor.json`);
const payer = process.env.PAYER ? loadKeypair(process.env.PAYER) : admin;
const mint = new PublicKey(process.env.FAUCET_MINT ?? "7xkUpbGZNXiEnugvSGTsuUGBba183o3uUwgVaaKGHyPd");
const dry = process.env.DRY === "1";
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

const cfg = await fetchOne<Config>(conn, "Config", pda.config());
if (!cfg) throw new Error("no program config on devnet");
if (!cfg.admin.equals(admin.publicKey)) throw new Error(`ADMIN is not the devnet admin (${cfg.admin.toBase58()})`);
const mintInfo = await conn.getParsedAccountInfo(mint);
const curMintAuth = (mintInfo.value?.data as { parsed: { info: { mintAuthority: string | null } } }).parsed.info.mintAuthority;
log("devnet ok", { keeper: `${cfg.keeper.toBase58()} → ${keeper.toBase58()}`, mintAuthority: `${curMintAuth} → ${relayer.toBase58()}` });
if (dry) process.exit(0);

// 1. fund first, so the keeper can post prices the moment it takes over
const lamports = (sol: number) => Math.round(sol * 1e9);
const fundR = Number(process.env.FUND_RELAYER_SOL ?? 2), fundK = Number(process.env.FUND_KEEPER_SOL ?? 1);
const [rBal, kBal] = await Promise.all([conn.getBalance(relayer), conn.getBalance(keeper)]);
const funds = [
  ...(rBal < lamports(fundR) ? [SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: relayer, lamports: lamports(fundR) - rBal })] : []),
  ...(kBal < lamports(fundK) ? [SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: keeper, lamports: lamports(fundK) - kBal })] : []),
];
if (funds.length) log("funded", await send(conn, funds, [payer]));
// 2. keeper
if (!cfg.keeper.equals(keeper)) log("keeper set", await send(conn, [ix.setKeeper(admin.publicKey, keeper)], [admin]));
// 3. test USDC mint authority (SPL Token SetAuthority, type MintTokens)
if (curMintAuth !== relayer.toBase58()) {
  if (curMintAuth !== mintAuth.publicKey.toBase58()) throw new Error(`MINT_AUTHORITY is not the mint's authority (${curMintAuth})`);
  const data = Buffer.concat([Buffer.from([6, 0, 1]), relayer.toBuffer()]);
  const setAuth = new TransactionInstruction({ programId: TOKEN_PROGRAM, keys: [{ pubkey: mint, isSigner: false, isWritable: true }, { pubkey: mintAuth.publicKey, isSigner: true, isWritable: false }], data });
  log("mint authority moved", await send(conn, [setAuth], [mintAuth]));
}
const after = await fetchOne<Config>(conn, "Config", pda.config());
log("done", { keeper: after!.keeper.toBase58(), relayerSol: (await conn.getBalance(relayer)) / 1e9, keeperSol: (await conn.getBalance(keeper)) / 1e9 });
