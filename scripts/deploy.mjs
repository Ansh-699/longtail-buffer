// Prints the commands that build and deploy the program. It runs neither:
// deploying spends SOL and needs the program keypair, so a person does it.
//
//   node scripts/deploy.mjs --program <program id> [--cluster devnet]
import { options } from "rollup-kit-web/scripts";

const o = options({ program: process.env.BUFFER_PROGRAM_ID ?? "<program id>", cluster: "devnet" });
console.log(`# 1. Build with the program's own address compiled in (build.rs reads BUFFER_PROGRAM_ID):
BUFFER_PROGRAM_ID=${o.program} cargo build-sbf --manifest-path programs/buffer/Cargo.toml --features bpf-entrypoint --sbf-out-dir target/deploy

# 2. The tests must pass on that binary before it goes anywhere:
cargo test -p buffer --features runtime-tests

# 3. Deploy (about 1 SOL of rent for a ~130 KB program; the keypair file is the program id's). The
#    admin must be the upgrade authority: InitConfig accepts no one else.
solana program deploy target/deploy/buffer.so --program-id <program keypair.json> --upgrade-authority <admin.json> --url ${o.cluster}

# 4. Initialise, signed by that upgrade authority:
node scripts/init.mjs --send --program ${o.program} --mint <usdc mint> --validator <magicblock validator> --keypair <admin.json> --keeper <keeper.json>`);
