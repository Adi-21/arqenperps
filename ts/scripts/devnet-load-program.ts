// Load the program onto DEVNET with the upgradeable loader (create buffer → write → verify →
// deploy), for SBPFv3 binaries that older Solana CLIs can't parse. The cluster still verifies
// the ELF. Refuses any cluster but devnet (genesis hash check). Mainnet deploys are run by the
// owner, never by this tool.
//
//   PAYER=~/.config/solana/id.json PROGRAM_KEYPAIR=../target/deploy/arqen_maker-keypair.json \
//   SO=../target/deploy/arqen_maker.so npx tsx scripts/devnet-load-program.ts
// Upgrade an existing devnet program (payer must be its upgrade authority; the new file must fit): UPGRADE=1 …
import { Connection, Keypair, PublicKey, SystemProgram, SYSVAR_CLOCK_PUBKEY, SYSVAR_RENT_PUBKEY, Transaction, TransactionInstruction, sendAndConfirmTransaction } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";

const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const BUFFER_META = 37; // enum tag (4) + Option<authority> (33)
const PROGRAM_SIZE = 36; // enum tag (4) + programdata address (32)
const CHUNK = 950;

const path = (p: string) => p.replace(/^~/, homedir());
const kp = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path(p), "utf8"))));
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n: number | bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function main() {
  const conn = new Connection(process.env.RPC_URL ?? "https://api.devnet.solana.com", "confirmed");
  if ((await conn.getGenesisHash()) !== DEVNET_GENESIS) throw new Error("refusing: this tool only loads programs on devnet");
  const payer = kp(process.env.PAYER ?? "~/.config/solana/id.json");
  const program = kp(process.env.PROGRAM_KEYPAIR!);
  const so = readFileSync(path(process.env.SO!));
  const maxLen = Number(process.env.MAX_LEN ?? Math.ceil(so.length * 1.3));
  const upgrade = process.env.UPGRADE === "1";
  const [programData] = PublicKey.findProgramAddressSync([program.publicKey.toBuffer()], LOADER);
  const existing = await conn.getAccountInfo(program.publicKey);
  if (existing && !upgrade) throw new Error(`program ${program.publicKey.toBase58()} already exists (set UPGRADE=1 to upgrade it)`);
  if (upgrade) {
    const pd = await conn.getAccountInfo(programData);
    if (!existing || !existing.owner.equals(LOADER) || !pd) throw new Error("UPGRADE=1 but the program isn't deployed on devnet");
    if (pd.data[12] !== 1 || !new PublicKey(pd.data.subarray(13, 45)).equals(payer.publicKey)) throw new Error("the payer is not this program's upgrade authority");
    if (pd.data.length - 45 < so.length) throw new Error(`new program (${so.length} bytes) is larger than the space on chain (${pd.data.length - 45}); extend first`);
  }
  log("devnet ok; program", program.publicKey.toBase58(), "size", so.length, "max", maxLen, "payer", payer.publicKey.toBase58());

  // 1. Buffer (or resume an existing one: BUFFER=<address>, same authority, same size)
  const bufLen = BUFFER_META + so.length;
  let buffer: { publicKey: PublicKey };
  if (process.env.BUFFER) {
    buffer = { publicKey: new PublicKey(process.env.BUFFER) };
    const info = await conn.getAccountInfo(buffer.publicKey);
    if (!info || !info.owner.equals(LOADER) || info.data.length !== bufLen) throw new Error("BUFFER is not a loader buffer of this file's size");
    if (!new PublicKey(info.data.subarray(5, 37)).equals(payer.publicKey)) throw new Error("BUFFER authority is not the payer");
    log("resuming buffer", buffer.publicKey.toBase58());
  } else {
    const fresh = Keypair.generate();
    await sendAndConfirmTransaction(conn, new Transaction().add(
      SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: fresh.publicKey, lamports: await conn.getMinimumBalanceForRentExemption(bufLen), space: bufLen, programId: LOADER }),
      new TransactionInstruction({ programId: LOADER, keys: [{ pubkey: fresh.publicKey, isSigner: false, isWritable: true }, { pubkey: payer.publicKey, isSigner: false, isWritable: false }], data: u32(0) }),
    ), [payer, fresh]);
    buffer = fresh;
    log("buffer", buffer.publicKey.toBase58(), "(resume with BUFFER=<address>, or close with `solana program close <buffer>`)");
  }

  // 2. Write in parallel batches; 3. verify and rewrite any chunk that doesn't match.
  const offsets = Array.from({ length: Math.ceil(so.length / CHUNK) }, (_, i) => i * CHUNK);
  const write = (off: number, blockhash: string) => {
    const bytes = so.subarray(off, off + CHUNK);
    const tx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: blockhash }).add(
      new TransactionInstruction({ programId: LOADER, keys: [{ pubkey: buffer.publicKey, isSigner: false, isWritable: true }, { pubkey: payer.publicKey, isSigner: true, isWritable: false }], data: Buffer.concat([u32(1), u32(off), u64(bytes.length), bytes]) }),
    );
    tx.sign(payer);
    return conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 5 });
  };
  // Public devnet RPC allows only a few sends per second: pace (RATE tx/s), and keep going
  // round after round until every chunk matches.
  const rate = Number(process.env.RATE ?? 4);
  for (let round = 1; round <= 40; round++) {
    const data = (await conn.getAccountInfo(buffer.publicKey))!.data.subarray(BUFFER_META);
    const todo = offsets.filter((o) => !data.subarray(o, o + CHUNK).equals(so.subarray(o, o + CHUNK)));
    log(`round ${round}: ${todo.length}/${offsets.length} chunks to write`);
    if (todo.length === 0) break;
    let { blockhash } = await conn.getLatestBlockhash("confirmed");
    for (let i = 0; i < todo.length; i += rate) {
      if (i > 0 && i % (rate * 20) === 0) ({ blockhash } = await conn.getLatestBlockhash("confirmed"));
      await Promise.allSettled(todo.slice(i, i + rate).map((o) => write(o, blockhash)));
      await new Promise((r) => setTimeout(r, 1_100));
    }
    await new Promise((r) => setTimeout(r, 10_000));
  }
  const written = (await conn.getAccountInfo(buffer.publicKey))!.data.subarray(BUFFER_META);
  if (!written.equals(so)) throw new Error("buffer still differs from the file after retries; not deploying");
  log("buffer verified byte-for-byte");

  // 4. Deploy or upgrade (cluster verifies the ELF here).
  if (upgrade) {
    const sig = await sendAndConfirmTransaction(conn, new Transaction().add(
      new TransactionInstruction({
        programId: LOADER,
        keys: [
          { pubkey: programData, isSigner: false, isWritable: true },
          { pubkey: program.publicKey, isSigner: false, isWritable: true },
          { pubkey: buffer.publicKey, isSigner: false, isWritable: true },
          { pubkey: payer.publicKey, isSigner: false, isWritable: true }, // spill: buffer rent back to the payer
          { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
          { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
          { pubkey: payer.publicKey, isSigner: true, isWritable: false },
        ],
        data: u32(3),
      }),
    ), [payer]);
    log("upgraded", program.publicKey.toBase58(), "tx", sig);
    return;
  }
  const sig = await sendAndConfirmTransaction(conn, new Transaction().add(
    SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: program.publicKey, lamports: await conn.getMinimumBalanceForRentExemption(PROGRAM_SIZE), space: PROGRAM_SIZE, programId: LOADER }),
    new TransactionInstruction({
      programId: LOADER,
      keys: [
        { pubkey: payer.publicKey, isSigner: true, isWritable: true },
        { pubkey: programData, isSigner: false, isWritable: true },
        { pubkey: program.publicKey, isSigner: false, isWritable: true },
        { pubkey: buffer.publicKey, isSigner: false, isWritable: true },
        { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
        { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        { pubkey: payer.publicKey, isSigner: true, isWritable: false },
      ],
      data: Buffer.concat([u32(2), u64(maxLen)]),
    }),
  ), [payer, program]);
  log("deployed", program.publicKey.toBase58(), "tx", sig);
}

main().catch((e) => {
  console.error("FAILED:", (e as Error).message, (e as { logs?: string[] }).logs?.slice(-4) ?? "");
  process.exit(1);
});
