//! The program as the service sees it: its addresses, its accounts read
//! with the program's own layouts, and the instructions the service sends.
//! The tests rebuild the instructions recorded in the client fixtures
//! (`clients/buffer/fixtures/buffer.json`), which the program accepted in a
//! LiteSVM run, byte for byte.

use anyhow::{bail, Result};
use buffer::{opcode, series::crank_seed, state::*};
use feed_kit::solana::{find_program_address, pubkey, AccountMeta, Instruction, Pubkey};
use rollup_kit::{
    account::Layout,
    magicblock::{self, Nonce},
    per::crank,
    pinocchio::Address,
};

pub const SYSTEM_PROGRAM: Pubkey = [0; 32];
pub const TOKEN_PROGRAM: &str = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
pub const ATA_PROGRAM: &str = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

/// An account of type `T` from the bytes an RPC returned: checks the
/// length, the type and the version, then copies (the bytes need not be
/// aligned).
pub fn read<T: Layout + Copy>(data: &[u8]) -> Result<T> {
    if data.len() < size_of::<T>() {
        bail!("account is {} bytes, need {}", data.len(), size_of::<T>());
    }
    if data[..8] != T::DISC || data[8] != T::VERSION {
        bail!(
            "not a {} account of version {}",
            String::from_utf8_lossy(&T::DISC),
            T::VERSION
        );
    }
    // SAFETY: every layout is `repr(C)` integers and byte arrays, valid for
    // any bit pattern, and the length was checked.
    Ok(unsafe { std::ptr::read_unaligned(data.as_ptr().cast::<T>()) })
}

fn w(key: Pubkey) -> AccountMeta {
    AccountMeta {
        pubkey: key,
        is_signer: false,
        is_writable: true,
    }
}
fn r(key: Pubkey) -> AccountMeta {
    AccountMeta {
        pubkey: key,
        is_signer: false,
        is_writable: false,
    }
}
fn rs(key: Pubkey) -> AccountMeta {
    AccountMeta {
        pubkey: key,
        is_signer: true,
        is_writable: false,
    }
}
fn ws(key: Pubkey) -> AccountMeta {
    AccountMeta {
        pubkey: key,
        is_signer: true,
        is_writable: true,
    }
}

/// The accounts of one wallet.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct UserAddresses {
    pub receipt: Pubkey,
    pub user: Pubkey,
    pub ticket: Pubkey,
    /// The owner's associated token account for the vault's mint.
    pub token: Pubkey,
}

/// The program's fixed addresses, and the board in use.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Program {
    pub id: Pubkey,
    pub mint: Pubkey,
    /// All zeros in local mode.
    pub validator: Pubkey,
    pub config: Pubkey,
    pub vault: Pubkey,
    pub vault_authority: Pubkey,
    pub checkpoint: Pubkey,
    pub pool: Pubkey,
    pub series: Pubkey,
    /// The board the builders name: `["board", nonce]` at the nonce the
    /// checkpoint account keeps ([`Program::with_board`]). All zeros until
    /// that is known, and the program refuses what names it then.
    pub board: Pubkey,
}

impl Program {
    pub fn new(id: Pubkey, mint: Pubkey, validator: Pubkey) -> Self {
        let pda = |seed: &[u8]| find_program_address(&[seed], &id);
        Self {
            id,
            mint,
            validator,
            config: pda(CONFIG_SEED),
            vault: pda(VAULT_SEED),
            vault_authority: pda(VAULT_AUTHORITY_SEED),
            checkpoint: pda(CHECKPOINT_SEED),
            pool: pda(POOL_SEED),
            series: pda(SERIES_SEED),
            board: [0; 32],
        }
    }

    /// The board at `nonce`: not at a fixed address, because anyone could
    /// block one for good by funding it on Solana first.
    pub fn board_at(&self, nonce: &Nonce) -> Pubkey {
        find_program_address(&[BOARD_SEED, nonce], &self.id)
    }

    /// This program naming the board at the checkpoint account's `nonce`.
    pub fn with_board(mut self, nonce: &Nonce) -> Self {
        self.board = self.board_at(nonce);
        self
    }

    pub fn user(&self, owner: &Pubkey) -> UserAddresses {
        let pda = |seed: &[u8]| find_program_address(&[seed, owner], &self.id);
        let token_program = pubkey(TOKEN_PROGRAM).expect("constant");
        UserAddresses {
            receipt: pda(RECEIPT_SEED),
            user: pda(USER_SEED),
            ticket: pda(TICKET_SEED),
            token: find_program_address(
                &[owner, &token_program, &self.mint],
                &pubkey(ATA_PROGRAM).expect("constant"),
            ),
        }
    }

    /// The Hydra crank that samples listing `series_id` in `slot`, made at
    /// `nonce` (the series keeps it).
    pub fn sample_crank(&self, slot: u8, series_id: u32, nonce: &Nonce) -> Pubkey {
        let sponsor = Address::new_from_array(self.checkpoint);
        let seed = crank::nonce_seed(crank_seed(slot, series_id), nonce);
        crank::crank_address(&sponsor, &seed).to_bytes()
    }

    /// What a committing instruction appends in rollup mode.
    fn commit_tail(&self) -> Vec<AccountMeta> {
        if self.validator == [0; 32] {
            return vec![];
        }
        vec![
            w(magicblock::MAGIC_CONTEXT_ID.to_bytes()),
            w(magicblock::fee_vault_address(&self.validator).to_bytes()),
            r(magicblock::MAGIC_PROGRAM_ID.to_bytes()),
        ]
    }

    fn ix(&self, data: Vec<u8>, accounts: Vec<AccountMeta>) -> Instruction {
        Instruction {
            program_id: self.id,
            accounts,
            data,
        }
    }

    // ---- the keeper's

    /// The board at `nonce` (fresh for every try), unless the board the
    /// checkpoint account names, at `current`, still exists.
    pub fn init_board(&self, keeper: &Pubkey, nonce: &Nonce, current: &Nonce) -> Instruction {
        let mut accounts = vec![
            ws(*keeper),
            r(self.config),
            w(self.checkpoint),
            w(self.board_at(nonce)),
            r(SYSTEM_PROGRAM),
            w(magicblock::EPHEMERAL_VAULT_ID.to_bytes()),
            r(magicblock::MAGIC_PROGRAM_ID.to_bytes()),
        ];
        if *current != [0; 8] {
            accounts.push(r(self.board_at(current)));
        }
        let mut data = vec![opcode::INIT_BOARD];
        data.extend_from_slice(nonce);
        self.ix(data, accounts)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn list_series(
        &self,
        keeper: &Pubkey,
        slot: u8,
        asset: u8,
        expiry: i64,
        buy_until: i64,
        max_cap_bps: u16,
        max_notional: u64,
    ) -> Instruction {
        let mut data = vec![opcode::LIST_SERIES, slot, asset];
        data.extend_from_slice(&expiry.to_le_bytes());
        data.extend_from_slice(&buy_until.to_le_bytes());
        data.extend_from_slice(&max_cap_bps.to_le_bytes());
        data.extend_from_slice(&max_notional.to_le_bytes());
        self.ix(
            data,
            vec![
                rs(*keeper),
                r(self.config),
                w(self.series),
                r(self.checkpoint),
                w(self.board),
            ],
        )
    }

    /// The crank of listing `series_id` in `slot`, at `nonce` (fresh for
    /// every try). The keeper never sends it: it samples itself
    /// (`keeper::samples`), since the crank's runs are counted for slots
    /// slower than a hosted rollup's. Kept, and checked against the
    /// program's fixture, for the day the crank counts time.
    #[allow(dead_code)]
    pub fn schedule_sample(
        &self,
        keeper: &Pubkey,
        slot: u8,
        series_id: u32,
        nonce: &Nonce,
    ) -> Instruction {
        let mut data = vec![opcode::SCHEDULE_SAMPLE, slot];
        data.extend_from_slice(nonce);
        self.ix(
            data,
            vec![
                rs(*keeper),
                r(self.config),
                w(self.checkpoint),
                w(self.series),
                r(self.board),
                w(self.sample_crank(slot, series_id, nonce)),
                w(magicblock::EPHEMERAL_VAULT_ID.to_bytes()),
                r(magicblock::MAGIC_PROGRAM_ID.to_bytes()),
                r(crank::HYDRA_EPHEMERAL_PROGRAM_ID.to_bytes()),
            ],
        )
    }

    pub fn sample(&self, slot: u8) -> Instruction {
        self.ix(
            vec![opcode::SAMPLE, slot],
            vec![w(self.series), r(self.checkpoint), w(self.board)],
        )
    }

    pub fn finalize(&self, slot: u8) -> Instruction {
        self.ix(
            vec![opcode::FINALIZE, slot],
            vec![w(self.series), r(self.checkpoint), w(self.board)],
        )
    }

    /// The accounts of an instruction that moves cash between a user and
    /// the pool, after its signer.
    fn trade(&self, owner: &Pubkey) -> Vec<AccountMeta> {
        let u = self.user(owner);
        vec![
            w(u.user),
            r(u.receipt),
            r(u.ticket),
            w(self.pool),
            w(self.series),
            r(self.board),
            w(self.checkpoint),
        ]
    }

    pub fn settle_position(&self, owner: &Pubkey, index: u8) -> Instruction {
        self.ix(vec![opcode::SETTLE_POSITION, index], self.trade(owner))
    }

    pub fn begin_checkpoint(&self, keeper: &Pubkey) -> Instruction {
        self.ix(
            vec![opcode::BEGIN_CHECKPOINT],
            vec![rs(*keeper), r(self.config), w(self.checkpoint)],
        )
    }

    pub fn checkpoint_user(&self, owner: &Pubkey) -> Instruction {
        let u = self.user(owner);
        let mut accounts = vec![
            w(self.checkpoint),
            r(self.config),
            w(u.user),
            r(u.receipt),
            w(u.ticket),
        ];
        accounts.extend(self.commit_tail());
        self.ix(vec![opcode::CHECKPOINT_USER], accounts)
    }

    pub fn finish_checkpoint(&self, keeper: &Pubkey) -> Instruction {
        let mut accounts = vec![
            rs(*keeper),
            r(self.config),
            w(self.checkpoint),
            w(self.pool),
            w(self.series),
        ];
        accounts.extend(self.commit_tail());
        self.ix(vec![opcode::FINISH_CHECKPOINT], accounts)
    }

    /// Mainnet, by anyone.
    pub fn pay_withdrawal(&self, owner: &Pubkey) -> Instruction {
        let u = self.user(owner);
        self.ix(
            vec![opcode::PAY_WITHDRAWAL],
            vec![
                r(self.config),
                w(u.receipt),
                r(u.user),
                r(u.ticket),
                r(self.checkpoint),
                w(self.vault),
                r(self.vault_authority),
                w(u.token),
                r(pubkey(TOKEN_PROGRAM).expect("constant")),
            ],
        )
    }

    // ---- the reporter's

    #[allow(clippy::too_many_arguments)]
    pub fn post_price(
        &self,
        reporter: &Pubkey,
        asset: u8,
        price: i64,
        confidence: u64,
        publish_time: i64,
        vol_bps: u32,
        fwd_bps: i32,
    ) -> Instruction {
        let mut data = vec![opcode::POST_PRICE, asset];
        data.extend_from_slice(&price.to_le_bytes());
        data.extend_from_slice(&confidence.to_le_bytes());
        data.extend_from_slice(&publish_time.to_le_bytes());
        data.extend_from_slice(&vol_bps.to_le_bytes());
        data.extend_from_slice(&fwd_bps.to_le_bytes());
        self.ix(
            data,
            vec![
                rs(*reporter),
                r(self.config),
                r(self.checkpoint),
                w(self.board),
            ],
        )
    }

    /// At most 32 quotes: `(slot, one cap per buffer tier)`.
    pub fn post_quotes(&self, reporter: &Pubkey, quotes: &[(u8, [u16; 3])]) -> Instruction {
        let mut data = vec![opcode::POST_QUOTES, quotes.len() as u8];
        for (slot, caps) in quotes {
            data.push(*slot);
            for cap in caps {
                data.extend_from_slice(&cap.to_le_bytes());
            }
        }
        self.ix(
            data,
            vec![
                rs(*reporter),
                r(self.config),
                r(self.series),
                r(self.checkpoint),
                w(self.board),
            ],
        )
    }

    pub fn post_pool_mark(&self, reporter: &Pubkey, mark: u64) -> Instruction {
        let mut data = vec![opcode::POST_POOL_MARK];
        data.extend_from_slice(&mark.to_le_bytes());
        self.ix(
            data,
            vec![
                rs(*reporter),
                r(self.config),
                r(self.pool),
                r(self.checkpoint),
                w(self.board),
            ],
        )
    }

    pub fn fill_exit(
        &self,
        reporter: &Pubkey,
        owner: &Pubkey,
        index: u8,
        value: u64,
    ) -> Instruction {
        let mut data = vec![opcode::FILL_EXIT, index];
        data.extend_from_slice(&value.to_le_bytes());
        let mut accounts = vec![rs(*reporter), r(self.config)];
        accounts.extend(self.trade(owner));
        self.ix(data, accounts)
    }

    // ---- the hedger's

    /// Cash of `owner` to the pool for no shares: how a live hedge venue's
    /// gains reach the pool. The paper venue never sends it.
    #[allow(dead_code)]
    pub fn donate(&self, owner: &Pubkey, amount: u64) -> Instruction {
        let u = self.user(owner);
        let mut data = vec![opcode::DONATE];
        data.extend_from_slice(&amount.to_le_bytes());
        self.ix(
            data,
            vec![
                rs(*owner),
                w(u.user),
                r(u.receipt),
                r(u.ticket),
                w(self.pool),
                w(self.checkpoint),
            ],
        )
    }
}

#[cfg(test)]
mod tests {
    use feed_kit::solana::b58;
    use serde_json::Value;

    use super::*;

    fn fixture() -> Value {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../clients/buffer/fixtures/buffer.json"
        );
        serde_json::from_str(&std::fs::read_to_string(path).expect("the client fixtures")).unwrap()
    }

    fn program(fixture: &Value) -> Program {
        let key = |name: &str| pubkey(fixture["inputs"][name].as_str().unwrap()).unwrap();
        Program::new(
            pubkey(fixture["programId"].as_str().unwrap()).unwrap(),
            key("mint"),
            key("validator"),
        )
        .with_board(&nonce(&fixture["inputs"]["boardNonce"]))
    }

    fn nonce(hex: &Value) -> Nonce {
        unhex(hex.as_str().unwrap()).try_into().unwrap()
    }

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    fn unhex(text: &str) -> Vec<u8> {
        (0..text.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap())
            .collect()
    }

    /// `(args, data, accounts)` of the instruction recorded as `name`.
    fn recorded(fixture: &Value, name: &str) -> (Value, String, Vec<(String, bool, bool)>) {
        let entry = fixture["instructions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["name"] == name)
            .unwrap_or_else(|| panic!("no {name} in the fixtures"));
        let accounts = entry["accounts"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| {
                (
                    a[0].as_str().unwrap().to_string(),
                    a[1].as_bool().unwrap(),
                    a[2].as_bool().unwrap(),
                )
            })
            .collect();
        (
            entry["args"].clone(),
            entry["data"].as_str().unwrap().to_string(),
            accounts,
        )
    }

    fn key(args: &Value, name: &str) -> Pubkey {
        pubkey(args[name].as_str().unwrap()).unwrap()
    }
    fn int(args: &Value, name: &str) -> i64 {
        match &args[name] {
            Value::String(text) => text.parse().unwrap(),
            other => other.as_i64().unwrap(),
        }
    }

    #[track_caller]
    fn assert_same(fixture: &Value, name: &str, build: impl Fn(&Program, &Value) -> Instruction) {
        let (args, data, accounts) = recorded(fixture, name);
        let built = build(&program(fixture), &args);
        assert_eq!(hex(&built.data), data, "{name}: data");
        let ours: Vec<_> = built
            .accounts
            .iter()
            .map(|m| (b58(&m.pubkey), m.is_signer, m.is_writable))
            .collect();
        assert_eq!(ours, accounts, "{name}: accounts");
    }

    #[test]
    fn addresses_are_the_programs() {
        let fixture = fixture();
        let program = program(&fixture);
        let owner = pubkey(fixture["inputs"]["owner"].as_str().unwrap()).unwrap();
        let user = program.user(&owner);
        let crank = program.sample_crank(
            fixture["inputs"]["sampleSlot"].as_u64().unwrap() as u8,
            fixture["inputs"]["sampleSeriesId"].as_u64().unwrap() as u32,
            &nonce(&fixture["inputs"]["crankNonce"]),
        );
        for (name, ours) in [
            ("config", program.config),
            ("vault", program.vault),
            ("vaultAuthority", program.vault_authority),
            ("checkpoint", program.checkpoint),
            ("pool", program.pool),
            ("series", program.series),
            ("board", program.board),
            ("receipt", user.receipt),
            ("user", user.user),
            ("ticket", user.ticket),
            ("ata", user.token),
            ("sampleCrank", crank),
        ] {
            assert_eq!(
                b58(&ours),
                fixture["pdas"][name].as_str().unwrap(),
                "{name}"
            );
        }
    }

    #[test]
    fn every_instruction_the_service_sends_is_built_as_the_program_accepted_it() {
        let f = fixture();
        assert_same(&f, "initBoard", |p, a| {
            p.init_board(&key(a, "keeper"), &nonce(&a["nonce"]), &[0; 8])
        });
        assert_same(&f, "listSeries", |p, a| {
            p.list_series(
                &key(a, "keeper"),
                int(a, "slot") as u8,
                int(a, "asset") as u8,
                int(a, "expiry"),
                int(a, "buyUntil"),
                int(a, "maxCapBps") as u16,
                int(a, "maxNotional") as u64,
            )
        });
        assert_same(&f, "scheduleSample", |p, a| {
            p.schedule_sample(
                &key(a, "keeper"),
                int(a, "slot") as u8,
                int(a, "seriesId") as u32,
                &nonce(&a["nonce"]),
            )
        });
        assert_same(&f, "sample", |p, a| p.sample(int(a, "slot") as u8));
        assert_same(&f, "finalize", |p, a| p.finalize(int(a, "slot") as u8));
        assert_same(&f, "settlePosition", |p, a| {
            p.settle_position(&key(a, "owner"), int(a, "index") as u8)
        });
        assert_same(&f, "beginCheckpoint", |p, a| {
            p.begin_checkpoint(&key(a, "keeper"))
        });
        assert_same(&f, "checkpointUser", |p, a| {
            p.checkpoint_user(&key(a, "owner"))
        });
        assert_same(&f, "finishCheckpoint", |p, a| {
            p.finish_checkpoint(&key(a, "keeper"))
        });
        assert_same(&f, "payWithdrawal", |p, a| {
            p.pay_withdrawal(&key(a, "owner"))
        });
        assert_same(&f, "postPrice", |p, a| {
            p.post_price(
                &key(a, "reporter"),
                int(a, "asset") as u8,
                int(a, "price"),
                int(a, "confidence") as u64,
                int(a, "publishTime"),
                int(a, "volBps") as u32,
                int(a, "fwdBps") as i32,
            )
        });
        assert_same(&f, "postQuotes", |p, a| {
            let quotes: Vec<(u8, [u16; 3])> = a["quotes"]
                .as_array()
                .unwrap()
                .iter()
                .map(|quote| {
                    let caps: Vec<u16> = quote["caps"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|cap| cap.as_u64().unwrap() as u16)
                        .collect();
                    (int(quote, "slot") as u8, caps.try_into().unwrap())
                })
                .collect();
            p.post_quotes(&key(a, "reporter"), &quotes)
        });
        assert_same(&f, "postPoolMark", |p, a| {
            p.post_pool_mark(&key(a, "reporter"), int(a, "mark") as u64)
        });
        assert_same(&f, "fillExit", |p, a| {
            p.fill_exit(
                &key(a, "reporter"),
                &key(a, "owner"),
                int(a, "index") as u8,
                int(a, "value") as u64,
            )
        });
        assert_same(&f, "donate", |p, a| {
            p.donate(&key(a, "owner"), int(a, "amount") as u64)
        });
    }

    #[test]
    fn local_mode_commits_nothing() {
        let f = fixture();
        let rollup = program(&f);
        let local = Program::new(rollup.id, rollup.mint, [0; 32]);
        let owner = [9; 32];
        assert_eq!(rollup.checkpoint_user(&owner).accounts.len(), 8);
        assert_eq!(local.checkpoint_user(&owner).accounts.len(), 5);
        assert_eq!(local.finish_checkpoint(&owner).accounts.len(), 5);
    }

    #[test]
    fn accounts_are_read_with_the_programs_layouts() {
        let f = fixture();
        let bytes = |name: &str| unhex(f["samples"][name]["hex"].as_str().unwrap());
        let values = |name: &str| f["samples"][name]["values"].clone();

        let pool: Pool = read(&bytes("pool")).unwrap();
        assert_eq!(pool.cash, int(&values("pool"), "cash"));
        assert_eq!(pool.locked as i64, int(&values("pool"), "locked"));
        assert_eq!(pool.shares as i64, int(&values("pool"), "shares"));

        let user: User = read(&bytes("user")).unwrap();
        let expected = values("user");
        assert_eq!(b58(&user.owner), expected["owner"].as_str().unwrap());
        assert_eq!(user.cash, int(&expected, "cash"));
        assert_eq!(user.positions[0].state, POSITION_EXIT_REQUESTED);
        assert_eq!(
            user.positions[1].notional as i64,
            int(&expected["positions"][1], "notional")
        );

        let board: Board = read(&bytes("board")).unwrap();
        let expected = values("board");
        assert_eq!(
            board.assets[1].fwd_bps as i64,
            int(&expected["assets"][1], "fwdBps")
        );
        assert_eq!(
            board.quotes[0].settle_price as i64,
            int(&expected["quotes"][0], "settlePrice")
        );
        let table: SeriesTable = read(&bytes("series")).unwrap();
        assert_eq!(table.next_id as i64, int(&values("series"), "nextId"));
        let config: Config = read(&bytes("config")).unwrap();
        assert_eq!(config.validator, rollup_validator(&f));

        // Bytes of another type, a short account, a future version.
        assert!(read::<Pool>(&bytes("user")).is_err());
        assert!(read::<User>(&bytes("user")[..511]).is_err());
        let mut newer = bytes("pool");
        newer[8] = 2;
        assert!(read::<Pool>(&newer).is_err());
        // An odd offset: the copy does not need alignment.
        let mut shifted = vec![0u8];
        shifted.extend(bytes("pool"));
        assert_eq!(read::<Pool>(&shifted[1..]).unwrap().cash, pool.cash);
    }

    fn rollup_validator(fixture: &Value) -> Pubkey {
        pubkey(fixture["inputs"]["validator"].as_str().unwrap()).unwrap()
    }
}
