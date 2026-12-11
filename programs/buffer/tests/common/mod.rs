//! Buffer's test helpers on top of `rollup_kit_test::Env`: PDAs and one
//! method per instruction. Each method appends the rollup tails when the
//! world was initialised with a validator.
#![allow(dead_code, unused_imports)]

pub use buffer::{
    admin::SPONSOR_LAMPORTS,
    board::MAX_QUOTES_PER_POST,
    opcode::*,
    payoff,
    pool::DEAD_SHARES,
    series::{crank_seed, SAMPLE_INTERVAL_SLOTS, SAMPLE_QUIET, SAMPLE_RUNS, SCHEDULE_LEAD},
    state::*,
    Error, ID,
};
pub use rollup_kit::{
    magicblock::Nonce, per::crank, pinocchio::error::ProgramError, reference::Slot,
    Error as KitError,
};
pub use rollup_kit_test::*;

pub const LOCAL: [u8; 32] = [0; 32];
pub const VALIDATOR: [u8; 32] = [7; 32];
pub const MINT: Address = Address::new_from_array([2; 32]);
/// One USDC, and one dollar of price.
pub const USDC: u64 = 1_000_000;
pub const DAY: i64 = 86_400;
pub const SOL: u8 = 0;
pub const BTC: u8 = 1;
/// Tier indices into `BUFFER_TIERS`.
pub const B5: u8 = 0;
pub const B10: u8 = 1;
pub const B20: u8 = 2;
pub const HYDRA: Address = crank::HYDRA_EPHEMERAL_PROGRAM_ID;
/// The nonce `World::init_board` makes the board at, and the one
/// `World::schedule_sample` gives a crank.
pub const BOARD_NONCE: Nonce = *b"board-01";
pub const CRANK_NONCE: Nonce = *b"crank-01";

pub fn pda(seeds: &[&[u8]]) -> Address {
    Address::find_program_address(seeds, &ID).0
}
pub fn config() -> Address {
    pda(&[CONFIG_SEED])
}
pub fn vault() -> Address {
    pda(&[VAULT_SEED])
}
pub fn vault_authority() -> Address {
    pda(&[VAULT_AUTHORITY_SEED])
}
pub fn checkpoint() -> Address {
    pda(&[CHECKPOINT_SEED])
}
pub fn pool() -> Address {
    pda(&[POOL_SEED])
}
pub fn series() -> Address {
    pda(&[SERIES_SEED])
}
/// The board at `BOARD_NONCE`, the one every world makes.
pub fn board() -> Address {
    board_at(&BOARD_NONCE)
}
pub fn board_at(nonce: &Nonce) -> Address {
    pda(&[BOARD_SEED, nonce])
}
pub fn receipt(owner: &Address) -> Address {
    pda(&[RECEIPT_SEED, owner.as_ref()])
}
pub fn user(owner: &Address) -> Address {
    pda(&[USER_SEED, owner.as_ref()])
}
pub fn ticket(owner: &Address) -> Address {
    pda(&[TICKET_SEED, owner.as_ref()])
}
pub fn sample_crank(slot: u8, id: u32, nonce: &Nonce) -> Address {
    crank::crank_address(
        &checkpoint(),
        &crank::nonce_seed(crank_seed(slot, id), nonce),
    )
}

pub type Sent = Result<TransactionMetadata, String>;

/// The fee and delay settings of `InitConfig` and `SetRoles`.
#[derive(Clone, Copy, Debug)]
pub struct Settings {
    pub protocol_fee_bps: u16,
    pub exit_spread_bps: u16,
    pub util_max_bps: u16,
    pub withdraw_fee: u64,
    pub redeem_delay_s: u32,
}

impl Settings {
    pub const DEFAULT: Self = Self {
        protocol_fee_bps: 10,
        exit_spread_bps: 50,
        util_max_bps: 8_000,
        withdraw_fee: 0,
        redeem_delay_s: 3_600,
    };

    fn write(&self, data: &mut Vec<u8>) {
        data.extend_from_slice(&self.protocol_fee_bps.to_le_bytes());
        data.extend_from_slice(&self.exit_spread_bps.to_le_bytes());
        data.extend_from_slice(&self.util_max_bps.to_le_bytes());
        data.extend_from_slice(&self.withdraw_fee.to_le_bytes());
        data.extend_from_slice(&self.redeem_delay_s.to_le_bytes());
    }
}

pub struct World {
    pub env: Env,
    pub reporter: Keypair,
    pub keeper: Keypair,
    pub guardian: Keypair,
    pub treasury: Keypair,
    pub validator: [u8; 32],
    pub settings: Settings,
    /// The last price posted per asset, for `refresh`.
    pub prices: [i64; MAX_ASSETS],
    /// The nonce of the board in use: the one the checkpoint account keeps.
    pub board_nonce: Nonce,
}

impl World {
    /// The program loaded and the mint created; nothing initialised. The
    /// admin is `env.payer`, also the program's upgrade authority.
    pub fn bare() -> Self {
        let mut env = Env::new(ID, program_so!("buffer"));
        // A deploy names its upgrade authority; LiteSVM loads with none.
        let admin = env.payer.pubkey();
        env.set_upgrade_authority(Some(admin));
        env.create_mint(MINT, 6);
        let reporter = env.funded(Keypair::new_from_array([3; 32]));
        let keeper = env.funded(Keypair::new_from_array([4; 32]));
        let guardian = env.funded(Keypair::new_from_array([5; 32]));
        let treasury = env.funded(Keypair::new_from_array([6; 32]));
        Self {
            env,
            reporter,
            keeper,
            guardian,
            treasury,
            validator: LOCAL,
            settings: Settings::DEFAULT,
            prices: [0; MAX_ASSETS],
            board_nonce: BOARD_NONCE,
        }
    }

    /// Config, roles, two assets, the singletons and the board, in `validator`'s mode.
    pub fn setup(&mut self, validator: [u8; 32]) {
        self.init_config(validator).expect("InitConfig");
        self.set_roles().expect("SetRoles");
        for asset in [SOL, BTC] {
            self.set_asset(asset, 1, 5_000, 1_000_000 * USDC)
                .expect("SetAsset");
        }
        self.init_singletons().expect("InitSingletons");
        if self.rollup() {
            self.env.enter_rollup(&[checkpoint(), pool(), series()]);
        }
        self.init_board().expect("InitBoard");
    }

    /// Initialised in local mode with SOL at 150 dollars and bitcoin at 90,000.
    pub fn new() -> Self {
        let mut world = Self::bare();
        world.setup(LOCAL);
        world.post_price(SOL, 150 * USDC as i64);
        world.post_price(BTC, 90_000 * USDC as i64);
        world
    }

    pub fn rollup(&self) -> bool {
        self.validator != LOCAL
    }

    pub fn admin(&self) -> Address {
        self.env.payer.pubkey()
    }

    fn commit_tail(&self) -> Vec<AccountMeta> {
        if self.rollup() {
            commit_tail(&self.validator)
        } else {
            vec![]
        }
    }

    // ---- setup and roles

    pub fn init_config(&mut self, validator: [u8; 32]) -> Sent {
        self.validator = validator;
        let ix = self.init_config_ix(validator);
        self.env.send_payer(ix)
    }

    /// `InitConfig` by the admin, the program's upgrade authority.
    pub fn init_config_ix(&self, validator: [u8; 32]) -> Instruction {
        let mut data = vec![INIT_CONFIG];
        data.extend_from_slice(&validator);
        self.settings.write(&mut data);
        let accounts = vec![
            ws(self.admin()),
            w(config()),
            r(vault_authority()),
            w(vault()),
            r(MINT),
            r(TOKEN_PROGRAM),
            r(SYSTEM),
            r(self.env.program_data()),
        ];
        self.env.ix(data, accounts)
    }

    pub fn set_roles_as(&mut self, admin: &Keypair, new_admin: [u8; 32]) -> Sent {
        let mut data = vec![SET_ROLES];
        data.extend_from_slice(&new_admin);
        data.extend_from_slice(self.guardian.pubkey().as_ref());
        data.extend_from_slice(self.reporter.pubkey().as_ref());
        data.extend_from_slice(&[0; 32]);
        data.extend_from_slice(self.keeper.pubkey().as_ref());
        data.extend_from_slice(self.treasury.pubkey().as_ref());
        self.settings.write(&mut data);
        let accounts = vec![rs(admin.pubkey()), w(config())];
        self.env.send(self.env.ix(data, accounts), &[admin])
    }

    /// Writes `self.settings` and the world's role keys.
    pub fn set_roles(&mut self) -> Sent {
        let admin = self.env.payer.insecure_clone();
        self.set_roles_as(&admin, [0; 32])
    }

    pub fn set_asset_as(
        &mut self,
        admin: &Keypair,
        asset: u8,
        enabled: u8,
        max_cap_bps: u16,
        max_series_notional: u64,
    ) -> Sent {
        let mut data = vec![SET_ASSET, asset, enabled, 0];
        data.extend_from_slice(&max_cap_bps.to_le_bytes());
        data.extend_from_slice(&max_series_notional.to_le_bytes());
        let accounts = vec![rs(admin.pubkey()), w(config())];
        self.env.send(self.env.ix(data, accounts), &[admin])
    }

    pub fn set_asset(
        &mut self,
        asset: u8,
        enabled: u8,
        max_cap_bps: u16,
        max_notional: u64,
    ) -> Sent {
        let admin = self.env.payer.insecure_clone();
        self.set_asset_as(&admin, asset, enabled, max_cap_bps, max_notional)
    }

    pub fn set_pause(&mut self, signer: &Keypair, flags: u8) -> Sent {
        let accounts = vec![rs(signer.pubkey()), w(config())];
        self.env
            .send(self.env.ix(vec![SET_PAUSE, flags], accounts), &[signer])
    }

    pub fn pause(&mut self, flags: u8) {
        let admin = self.env.payer.insecure_clone();
        self.set_pause(&admin, flags).expect("SetPause");
    }

    pub fn init_singletons_as(&mut self, admin: &Keypair) -> Sent {
        let mut accounts = vec![
            ws(admin.pubkey()),
            r(config()),
            w(checkpoint()),
            w(pool()),
            w(series()),
            r(SYSTEM),
        ];
        if self.rollup() {
            for account in [checkpoint(), pool(), series()] {
                accounts.extend(self.env.delegation_tail(&account));
            }
        }
        self.env
            .send(self.env.ix(vec![INIT_SINGLETONS], accounts), &[admin])
    }

    pub fn init_singletons(&mut self) -> Sent {
        let admin = self.env.payer.insecure_clone();
        self.init_singletons_as(&admin)
    }

    /// The board in use: `["board", nonce]` at the nonce the checkpoint
    /// account keeps.
    pub fn board(&self) -> Address {
        board_at(&self.board_nonce)
    }

    /// `InitBoard` at `nonce`, with the board the checkpoint account names
    /// (if any) as the last account.
    pub fn init_board_ix(&self, keeper: &Address, nonce: &Nonce) -> Instruction {
        let mut accounts = vec![
            ws(*keeper),
            r(config()),
            w(checkpoint()),
            w(board_at(nonce)),
            r(SYSTEM),
            w(MAGIC_VAULT),
            r(MAGIC_PROGRAM),
        ];
        let current = self.stored_board_nonce();
        if current != [0; 8] {
            accounts.push(r(board_at(&current)));
        }
        let mut data = vec![INIT_BOARD];
        data.extend_from_slice(nonce);
        self.env.ix(data, accounts)
    }

    /// `InitBoard` at `nonce`; afterwards the world uses the board the
    /// checkpoint account names.
    pub fn init_board_at(&mut self, keeper: &Keypair, nonce: &Nonce) -> Sent {
        // The mock Magic program hands over an account the test staged.
        if self.rollup() && !self.env.exists(&board_at(nonce)) {
            self.env
                .stage_ephemeral(board_at(nonce), size_of::<Board>());
        }
        let ix = self.init_board_ix(&keeper.pubkey(), nonce);
        let sent = self.env.send(ix, &[keeper]);
        let current = self.stored_board_nonce();
        if current != [0; 8] {
            self.board_nonce = current;
        }
        sent
    }

    /// The board nonce the checkpoint account keeps (zeros: no board, or no
    /// checkpoint account yet).
    pub fn stored_board_nonce(&self) -> Nonce {
        if self.env.exists(&checkpoint()) {
            self.checkpoint_state().board_nonce
        } else {
            [0; 8]
        }
    }

    pub fn init_board_as(&mut self, keeper: &Keypair) -> Sent {
        let nonce = self.board_nonce;
        self.init_board_at(keeper, &nonce)
    }

    pub fn init_board(&mut self) -> Sent {
        let keeper = self.keeper.insecure_clone();
        self.init_board_as(&keeper)
    }

    // ---- custody

    pub fn open_account(&mut self, payer: &Keypair, owner: &Keypair) -> Sent {
        let key = owner.pubkey();
        let mut accounts = vec![
            ws(payer.pubkey()),
            rs(key),
            r(config()),
            w(receipt(&key)),
            w(user(&key)),
            w(ticket(&key)),
            r(SYSTEM),
        ];
        if self.rollup() {
            accounts.extend(self.env.delegation_tail(&user(&key)));
            accounts.extend(self.env.delegation_tail(&ticket(&key)));
        }
        self.env
            .send(self.env.ix(vec![OPEN_ACCOUNT], accounts), &[payer, owner])
    }

    /// A funded wallet holding `tokens` USDC atoms, with an open account
    /// whose rent the admin paid. Nothing deposited.
    pub fn wallet(&mut self, seed: u8, tokens: u64) -> Keypair {
        let owner = self.env.funded(Keypair::new_from_array([seed; 32]));
        self.env.mint_to(&MINT, &owner.pubkey(), tokens);
        let payer = self.env.payer.insecure_clone();
        self.open_account(&payer, &owner).expect("OpenAccount");
        if self.rollup() {
            let key = owner.pubkey();
            self.env.enter_rollup(&[user(&key), ticket(&key)]);
        }
        owner
    }

    /// A wallet that has deposited `tokens`.
    pub fn user(&mut self, seed: u8, tokens: u64) -> Keypair {
        let owner = self.wallet(seed, tokens);
        if tokens > 0 {
            self.deposit(&owner, tokens).expect("Deposit");
        }
        owner
    }

    pub fn ata(&self, owner: &Address) -> Address {
        self.env.ata(owner, &MINT)
    }

    pub fn deposit_ix(&self, owner: &Address, amount: u64) -> Instruction {
        let mut data = vec![DEPOSIT];
        data.extend_from_slice(&amount.to_le_bytes());
        let accounts = vec![
            rs(*owner),
            r(config()),
            w(receipt(owner)),
            w(self.ata(owner)),
            w(vault()),
            r(TOKEN_PROGRAM),
        ];
        self.env.ix(data, accounts)
    }

    pub fn deposit(&mut self, owner: &Keypair, amount: u64) -> Sent {
        let ix = self.deposit_ix(&owner.pubkey(), amount);
        self.env.send(ix, &[owner])
    }

    pub fn request_withdrawal(&mut self, owner: &Keypair, amount: u64) -> Sent {
        let key = owner.pubkey();
        let mut data = vec![REQUEST_WITHDRAWAL];
        data.extend_from_slice(&amount.to_le_bytes());
        let mut accounts = vec![
            rs(key),
            r(config()),
            w(user(&key)),
            r(receipt(&key)),
            w(ticket(&key)),
            w(pool()),
            w(checkpoint()),
            r(self.ata(&key)),
        ];
        accounts.extend(self.commit_tail());
        self.env.send(self.env.ix(data, accounts), &[owner])
    }

    pub fn pay_ix(&self, owner: &Address, token: Address) -> Instruction {
        let accounts = vec![
            r(config()),
            w(receipt(owner)),
            r(user(owner)),
            r(ticket(owner)),
            r(checkpoint()),
            w(vault()),
            r(vault_authority()),
            w(token),
            r(TOKEN_PROGRAM),
        ];
        self.env.ix(vec![PAY_WITHDRAWAL], accounts)
    }

    pub fn pay(&mut self, owner: &Address) -> Sent {
        let ix = self.pay_ix(owner, self.ata(owner));
        self.env.send_payer(ix)
    }

    pub fn release(&mut self, owner: &Keypair) -> Sent {
        let key = owner.pubkey();
        let mut accounts = vec![
            rs(key),
            r(config()),
            w(user(&key)),
            r(receipt(&key)),
            w(ticket(&key)),
            w(checkpoint()),
        ];
        accounts.extend(self.commit_tail());
        self.env
            .send(self.env.ix(vec![RELEASE_ACCOUNT], accounts), &[owner])
    }

    pub fn close_ix(&self, owner: &Address, rent_recipient: Address) -> Instruction {
        let accounts = vec![
            rs(*owner),
            r(config()),
            w(receipt(owner)),
            w(user(owner)),
            w(ticket(owner)),
            w(vault()),
            r(vault_authority()),
            w(self.ata(owner)),
            r(TOKEN_PROGRAM),
            w(rent_recipient),
        ];
        self.env.ix(vec![CLOSE_ACCOUNT], accounts)
    }

    /// `CloseAccount` with the rent going back to the admin, who paid it in
    /// `wallet`.
    pub fn close(&mut self, owner: &Keypair) -> Sent {
        let ix = self.close_ix(&owner.pubkey(), self.admin());
        self.env.send(ix, &[owner])
    }

    // ---- the board

    pub fn tick(&mut self, seconds: i64) {
        self.env.set_time(self.env.now + seconds);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn post_price_ix(
        &self,
        reporter: &Address,
        asset: u8,
        price: i64,
        confidence: u64,
        publish_time: i64,
        vol_bps: u32,
        fwd_bps: i32,
    ) -> Instruction {
        let mut data = vec![POST_PRICE, asset];
        data.extend_from_slice(&price.to_le_bytes());
        data.extend_from_slice(&confidence.to_le_bytes());
        data.extend_from_slice(&publish_time.to_le_bytes());
        data.extend_from_slice(&vol_bps.to_le_bytes());
        data.extend_from_slice(&fwd_bps.to_le_bytes());
        let accounts = vec![rs(*reporter), r(config()), r(checkpoint()), w(self.board())];
        self.env.ix(data, accounts)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn post_price_as(
        &mut self,
        reporter: &Keypair,
        asset: u8,
        price: i64,
        confidence: u64,
        publish_time: i64,
        vol_bps: u32,
        fwd_bps: i32,
    ) -> Sent {
        let ix = self.post_price_ix(
            &reporter.pubkey(),
            asset,
            price,
            confidence,
            publish_time,
            vol_bps,
            fwd_bps,
        );
        self.env.send(ix, &[reporter])
    }

    /// Posts `price` at the current time, with 80% volatility and no drift.
    pub fn post_now(&mut self, asset: u8, price: i64) -> Sent {
        let reporter = self.reporter.insecure_clone();
        let now = self.env.now;
        let sent = self.post_price_as(&reporter, asset, price, 0, now, 8_000, 0);
        if sent.is_ok() {
            self.prices[asset as usize] = price;
        }
        sent
    }

    /// Advances the clock one second and posts `price`.
    pub fn post_price(&mut self, asset: u8, price: i64) {
        self.tick(1);
        self.post_now(asset, price).expect("PostPrice");
    }

    /// Advances the clock one second and reposts every price, so all are fresh.
    pub fn refresh(&mut self) {
        self.tick(1);
        for asset in 0..MAX_ASSETS as u8 {
            let price = self.prices[asset as usize];
            if price > 0 {
                self.post_now(asset, price).expect("PostPrice");
            }
        }
    }

    /// Walks an asset's price to `target` in steps the move cap allows
    /// (10% every 100 seconds).
    pub fn walk_price(&mut self, asset: u8, target: i64) {
        loop {
            let last = self.prices[asset as usize];
            let next = target.clamp(last - last / 10, last + last / 10);
            self.tick(100);
            self.post_now(asset, next).expect("PostPrice");
            if next == target {
                return;
            }
        }
    }

    pub fn quotes_ix(&self, reporter: &Address, quotes: &[(u8, [u16; 3])]) -> Instruction {
        let mut data = vec![POST_QUOTES, quotes.len() as u8];
        for (slot, caps) in quotes {
            data.push(*slot);
            for cap in caps {
                data.extend_from_slice(&cap.to_le_bytes());
            }
        }
        let accounts = vec![
            rs(*reporter),
            r(config()),
            r(series()),
            r(checkpoint()),
            w(self.board()),
        ];
        self.env.ix(data, accounts)
    }

    pub fn quotes_as(&mut self, reporter: &Keypair, quotes: &[(u8, [u16; 3])]) -> Sent {
        let ix = self.quotes_ix(&reporter.pubkey(), quotes);
        self.env.send(ix, &[reporter])
    }

    pub fn quote(&mut self, slot: u8, caps: [u16; 3]) -> Sent {
        let reporter = self.reporter.insecure_clone();
        self.quotes_as(&reporter, &[(slot, caps)])
    }

    pub fn post_mark_ix(&self, reporter: &Address, mark: u64) -> Instruction {
        let mut data = vec![POST_POOL_MARK];
        data.extend_from_slice(&mark.to_le_bytes());
        let accounts = vec![
            rs(*reporter),
            r(config()),
            r(pool()),
            r(checkpoint()),
            w(self.board()),
        ];
        self.env.ix(data, accounts)
    }

    pub fn post_mark_as(&mut self, reporter: &Keypair, mark: u64) -> Sent {
        let ix = self.post_mark_ix(&reporter.pubkey(), mark);
        self.env.send(ix, &[reporter])
    }

    pub fn post_mark(&mut self, mark: u64) -> Sent {
        let reporter = self.reporter.insecure_clone();
        self.post_mark_as(&reporter, mark)
    }

    // ---- series

    #[allow(clippy::too_many_arguments)]
    pub fn list_as(
        &mut self,
        keeper: &Keypair,
        slot: u8,
        asset: u8,
        expiry: i64,
        buy_until: i64,
        max_cap_bps: u16,
        max_notional: u64,
    ) -> Sent {
        let mut data = vec![LIST_SERIES, slot, asset];
        data.extend_from_slice(&expiry.to_le_bytes());
        data.extend_from_slice(&buy_until.to_le_bytes());
        data.extend_from_slice(&max_cap_bps.to_le_bytes());
        data.extend_from_slice(&max_notional.to_le_bytes());
        let accounts = vec![
            rs(keeper.pubkey()),
            r(config()),
            w(series()),
            r(checkpoint()),
            w(self.board()),
        ];
        self.env.send(self.env.ix(data, accounts), &[keeper])
    }

    /// Lists `asset` in `slot`, expiring `days` from now, buyable until the
    /// fixing window opens, with a 30% cap limit and room for 100,000 USDC.
    pub fn list(&mut self, slot: u8, asset: u8, days: i64) -> i64 {
        let keeper = self.keeper.insecure_clone();
        let expiry = self.env.now + days * DAY;
        self.list_as(
            &keeper,
            slot,
            asset,
            expiry,
            expiry - FIXING_WINDOW,
            3_000,
            100_000 * USDC,
        )
        .expect("ListSeries");
        expiry
    }

    pub fn sample_ix(&self, slot: u8) -> Instruction {
        self.env.ix(
            vec![SAMPLE, slot],
            vec![w(series()), r(checkpoint()), w(self.board())],
        )
    }

    pub fn sample(&mut self, slot: u8) -> Sent {
        self.env.send_payer(self.sample_ix(slot))
    }

    pub fn finalize(&mut self, slot: u8) -> Sent {
        let ix = self.env.ix(
            vec![FINALIZE, slot],
            vec![w(series()), r(checkpoint()), w(self.board())],
        );
        self.env.send_payer(ix)
    }

    /// Samples `slot` `count` times, 10 seconds apart, starting now, with
    /// the asset's price reposted before each sample. Leaves the clock 10
    /// seconds after the last sample.
    pub fn take_samples(&mut self, slot: u8, asset: u8, count: u32) {
        for _ in 0..count {
            let price = self.prices[asset as usize];
            self.post_now(asset, price).expect("PostPrice");
            self.sample(slot).expect("Sample");
            self.tick(SAMPLE_SPACING);
        }
    }

    /// Runs a whole fixing at the asset's current price and finalises the
    /// series: jumps to the start of the window, takes 108 samples, jumps
    /// to expiry.
    pub fn fix(&mut self, slot: u8) {
        let listed = self.series_at(slot);
        self.env.set_time(listed.expiry - FIXING_WINDOW);
        self.take_samples(slot, listed.asset, MIN_SAMPLES);
        self.env.set_time(listed.expiry);
        self.finalize(slot).expect("Finalize");
    }

    pub fn schedule_sample_as(
        &mut self,
        keeper: &Keypair,
        slot: u8,
        nonce: &Nonce,
        crank: Address,
    ) -> Sent {
        let accounts = vec![
            rs(keeper.pubkey()),
            r(config()),
            w(checkpoint()),
            w(series()),
            r(self.board()),
            w(crank),
            w(MAGIC_VAULT),
            r(MAGIC_PROGRAM),
            r(HYDRA),
        ];
        let mut data = vec![SCHEDULE_SAMPLE, slot];
        data.extend_from_slice(nonce);
        self.env.send(self.env.ix(data, accounts), &[keeper])
    }

    /// `ScheduleSample` at `CRANK_NONCE`.
    pub fn schedule_sample(&mut self, slot: u8) -> Sent {
        let keeper = self.keeper.insecure_clone();
        let crank = sample_crank(slot, self.series_at(slot).id, &CRANK_NONCE);
        self.schedule_sample_as(&keeper, slot, &CRANK_NONCE, crank)
    }

    // ---- positions

    pub fn buy(
        &mut self,
        owner: &Keypair,
        slot: u8,
        tier: u8,
        notional: u64,
        min_cap: u16,
    ) -> Sent {
        let key = owner.pubkey();
        let mut data = vec![BUY, slot, tier];
        data.extend_from_slice(&notional.to_le_bytes());
        data.extend_from_slice(&min_cap.to_le_bytes());
        let accounts = vec![
            rs(key),
            r(config()),
            w(user(&key)),
            r(receipt(&key)),
            r(ticket(&key)),
            w(pool()),
            w(series()),
            r(self.board()),
            w(checkpoint()),
        ];
        self.env.send(self.env.ix(data, accounts), &[owner])
    }

    pub fn request_exit(&mut self, owner: &Keypair, index: u8, min_out: u64) -> Sent {
        let key = owner.pubkey();
        let mut data = vec![REQUEST_EXIT, index];
        data.extend_from_slice(&min_out.to_le_bytes());
        let accounts = vec![rs(key), w(user(&key))];
        self.env.send(self.env.ix(data, accounts), &[owner])
    }

    pub fn cancel_exit(&mut self, owner: &Keypair, index: u8) -> Sent {
        let key = owner.pubkey();
        let accounts = vec![rs(key), w(user(&key))];
        self.env
            .send(self.env.ix(vec![CANCEL_EXIT, index], accounts), &[owner])
    }

    pub fn fill_exit_as(
        &mut self,
        reporter: &Keypair,
        owner: &Address,
        index: u8,
        value: u64,
    ) -> Sent {
        let mut data = vec![FILL_EXIT, index];
        data.extend_from_slice(&value.to_le_bytes());
        let accounts = vec![
            rs(reporter.pubkey()),
            r(config()),
            w(user(owner)),
            r(receipt(owner)),
            r(ticket(owner)),
            w(pool()),
            w(series()),
            r(self.board()),
            w(checkpoint()),
        ];
        self.env.send(self.env.ix(data, accounts), &[reporter])
    }

    pub fn fill_exit(&mut self, owner: &Address, index: u8, value: u64) -> Sent {
        let reporter = self.reporter.insecure_clone();
        self.fill_exit_as(&reporter, owner, index, value)
    }

    pub fn settle_ix(&self, owner: &Address, index: u8) -> Instruction {
        let accounts = vec![
            w(user(owner)),
            r(receipt(owner)),
            r(ticket(owner)),
            w(pool()),
            w(series()),
            r(self.board()),
            w(checkpoint()),
        ];
        self.env.ix(vec![SETTLE_POSITION, index], accounts)
    }

    pub fn settle(&mut self, owner: &Address, index: u8) -> Sent {
        self.env.send_payer(self.settle_ix(owner, index))
    }

    // ---- the pool

    pub fn lp_deposit(&mut self, owner: &Keypair, amount: u64) -> Sent {
        let key = owner.pubkey();
        let mut data = vec![LP_DEPOSIT];
        data.extend_from_slice(&amount.to_le_bytes());
        let accounts = vec![
            rs(key),
            r(config()),
            w(user(&key)),
            r(receipt(&key)),
            r(ticket(&key)),
            w(pool()),
            r(self.board()),
            w(checkpoint()),
        ];
        self.env.send(self.env.ix(data, accounts), &[owner])
    }

    pub fn lp_request_redeem(&mut self, owner: &Keypair, shares: u64) -> Sent {
        let key = owner.pubkey();
        let mut data = vec![LP_REQUEST_REDEEM];
        data.extend_from_slice(&shares.to_le_bytes());
        let accounts = vec![rs(key), w(user(&key))];
        self.env.send(self.env.ix(data, accounts), &[owner])
    }

    pub fn lp_redeem(&mut self, owner: &Keypair) -> Sent {
        let key = owner.pubkey();
        let accounts = vec![
            rs(key),
            r(config()),
            w(user(&key)),
            r(receipt(&key)),
            r(ticket(&key)),
            w(pool()),
            r(self.board()),
            w(checkpoint()),
        ];
        self.env
            .send(self.env.ix(vec![LP_REDEEM], accounts), &[owner])
    }

    /// A wallet that deposits `tokens` and puts all of it into the pool.
    pub fn provider(&mut self, seed: u8, tokens: u64) -> Keypair {
        let owner = self.user(seed, tokens);
        self.lp_deposit(&owner, tokens).expect("LpDeposit");
        owner
    }

    pub fn collect_fees_as(&mut self, admin: &Keypair, treasury: &Address) -> Sent {
        let accounts = vec![
            rs(admin.pubkey()),
            r(config()),
            w(pool()),
            w(user(treasury)),
            r(receipt(treasury)),
            r(ticket(treasury)),
            w(checkpoint()),
        ];
        self.env
            .send(self.env.ix(vec![COLLECT_FEES], accounts), &[admin])
    }

    pub fn donate(&mut self, owner: &Keypair, amount: u64) -> Sent {
        let key = owner.pubkey();
        let mut data = vec![DONATE];
        data.extend_from_slice(&amount.to_le_bytes());
        let accounts = vec![
            rs(key),
            w(user(&key)),
            r(receipt(&key)),
            r(ticket(&key)),
            w(pool()),
            w(checkpoint()),
        ];
        self.env.send(self.env.ix(data, accounts), &[owner])
    }

    // ---- the checkpoint

    pub fn begin_as(&mut self, keeper: &Keypair) -> Sent {
        let accounts = vec![rs(keeper.pubkey()), r(config()), w(checkpoint())];
        self.env
            .send(self.env.ix(vec![BEGIN_CHECKPOINT], accounts), &[keeper])
    }

    pub fn begin(&mut self) -> Sent {
        let keeper = self.keeper.insecure_clone();
        self.begin_as(&keeper)
    }

    pub fn checkpoint_user(&mut self, owner: &Address) -> Sent {
        let mut accounts = vec![
            w(checkpoint()),
            r(config()),
            w(user(owner)),
            r(receipt(owner)),
            w(ticket(owner)),
        ];
        accounts.extend(self.commit_tail());
        self.env
            .send_payer(self.env.ix(vec![CHECKPOINT_USER], accounts))
    }

    pub fn finish_as(&mut self, keeper: &Keypair) -> Sent {
        let mut accounts = vec![
            rs(keeper.pubkey()),
            r(config()),
            w(checkpoint()),
            w(pool()),
            w(series()),
        ];
        accounts.extend(self.commit_tail());
        self.env
            .send(self.env.ix(vec![FINISH_CHECKPOINT], accounts), &[keeper])
    }

    pub fn finish(&mut self) -> Sent {
        let keeper = self.keeper.insecure_clone();
        self.finish_as(&keeper)
    }

    /// A whole checkpoint over `owners`: begin, write each flagged account,
    /// finish.
    pub fn checkpoint(&mut self, owners: &[Address]) {
        self.begin().expect("BeginCheckpoint");
        for owner in owners {
            if self.account(owner).flags & USER_DIRTY != 0 {
                self.checkpoint_user(owner).expect("CheckpointUser");
            }
        }
        self.finish().expect("FinishCheckpoint");
    }

    // ---- reading state

    pub fn account(&self, owner: &Address) -> User {
        self.env.get::<User>(&user(owner))
    }
    pub fn cash(&self, owner: &Address) -> i64 {
        self.account(owner).cash
    }
    pub fn receipt_of(&self, owner: &Address) -> Receipt {
        self.env.get::<Receipt>(&receipt(owner))
    }
    pub fn ticket_of(&self, owner: &Address) -> Ticket {
        self.env.get::<Ticket>(&ticket(owner))
    }
    pub fn pool_state(&self) -> Pool {
        self.env.get::<Pool>(&pool())
    }
    pub fn checkpoint_state(&self) -> Checkpoint {
        self.env.get::<Checkpoint>(&checkpoint())
    }
    pub fn config_state(&self) -> Config {
        self.env.get::<Config>(&config())
    }
    pub fn series_at(&self, slot: u8) -> Series {
        self.env.get::<SeriesTable>(&series()).series[slot as usize]
    }
    pub fn quote_at(&self, slot: u8) -> Quote {
        self.board_state().quotes[slot as usize]
    }
    pub fn board_state(&self) -> Board {
        self.env.get::<Board>(&self.board())
    }
    pub fn wallet_tokens(&self, owner: &Address) -> u64 {
        self.env.token_balance(&self.ata(owner))
    }
    pub fn vault_tokens(&self) -> u64 {
        self.env.token_balance(&vault())
    }

    /// Makes the user's delegated accounts and the checkpoint look the way
    /// mainnet shows them (held by the delegation program), as
    /// `PayWithdrawal` reads them after a commit.
    pub fn as_mainnet_copies(&mut self, owner: &Address) {
        for address in [user(owner), ticket(owner), checkpoint()] {
            self.env.set_owner(address, DELEGATION_PROGRAM);
        }
    }

    pub fn as_rollup_copies(&mut self, owner: &Address) {
        for address in [user(owner), ticket(owner), checkpoint()] {
            self.env.set_owner(address, ID);
        }
    }
}
