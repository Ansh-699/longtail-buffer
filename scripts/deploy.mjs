// Prints the commands that build and deploy the program. It runs neither:
// deploying spends SOL and needs the program keypair, so a person does it.
//
//   node scripts/deploy.mjs --program <program id> [--cluster devnet]
import { options } from "rollup-kit-web/scripts";

const o = options({ program: process.env.BUFFER_PROGRAM_ID ?? "<program id>", cluster: "devnet" });
const dir = `target/release-${o.program}`;
console.log(`# 1. Build with the program's own address compiled in (build.rs reads BUFFER_PROGRAM_ID), into a
#    directory of its own: target/deploy keeps the placeholder build the tests load by default.
BUFFER_PROGRAM_ID=${o.program} cargo build-sbf --manifest-path programs/buffer/Cargo.toml --features bpf-entrypoint --sbf-out-dir ${dir}

# 2. The tests must pass on that binary before it goes anywhere: built with the same address (a test
#    binary without it loads the program at the placeholder and every instruction is refused with
#    IncorrectProgramId) and loading the binary of step 1 (cargo runs tests in programs/buffer, so
#    the path is absolute). The client fixtures hold the placeholder's addresses, so their one test
#    is left to the usual run.
BUFFER_PROGRAM_ID=${o.program} SBF_OUT_DIR="$PWD/${dir}" REQUIRE_REAL_DLP=1 cargo test -p buffer --features runtime-tests -- --skip client_fixtures_are_current

# 3. Deploy (about 1 SOL of rent for a ~130 KB program; the keypair file is the program id's). The
#    admin must be the upgrade authority: InitConfig accepts no one else.
solana program deploy ${dir}/buffer.so --program-id <program keypair.json> --upgrade-authority <admin.json> --url ${o.cluster}

# 4. Initialise, signed by that upgrade authority:
node scripts/init.mjs --send --program ${o.program} --mint <usdc mint> --validator <magicblock validator> --keypair <admin.json> --keeper <keeper.json>`);
