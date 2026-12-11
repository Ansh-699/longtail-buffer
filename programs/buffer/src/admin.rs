//! Setup and roles. All mainnet.

use pinocchio::{cpi::Signer, error::ProgramError, AccountView, Address, ProgramResult};
use pinocchio_system::instructions::Transfer;
use pinocchio_token::instructions::InitializeAccount3;
use rollup_kit::{
    account::{bytes_mut, create_pda, init_header, load_mut, require_upgrade_authority, Layout},
    magicblock::{self, DelegationTail},
    seeds, Error as KitError, Reader,
};

use crate::{error::Error, state::*};

const TOKEN_ACCOUNT_LEN: usize = 165;
/// Bytes of one sample crank: Hydra's 120-byte header plus one instruction
/// over three accounts with three bytes of data (258 on the local rollup).
pub const CRANK_SPACE: usize = 258;
/// Lamports the checkpoint takes into the rollup: rent of the board and of
/// 64 sample cranks. The keeper tops it up after that.
pub const SPONSOR_LAMPORTS: u64 =
    magicblock::ephemeral_rent(Board::LEN) + 64 * magicblock::ephemeral_rent(CRANK_SPACE);

/// The fee and delay settings shared by `InitConfig` and `SetRoles`:
/// `protocol_fee_bps u16, exit_spread_bps u16, util_max_bps u16,
/// withdraw_fee u64, redeem_delay_s u32`.
fn read_settings(config: &mut Config, data: &mut Reader) -> ProgramResult {
    let protocol_fee_bps = data.u16()?;
    let exit_spread_bps = data.u16()?;
    let util_max_bps = data.u16()?;
    let withdraw_fee = data.u64()?;
    let redeem_delay_s = data.u32()?;
    if protocol_fee_bps > MAX_PROTOCOL_FEE_BPS
        || exit_spread_bps > MAX_EXIT_SPREAD_BPS
        || util_max_bps > 10_000
        || withdraw_fee > MAX_WITHDRAW_FEE
        || redeem_delay_s > MAX_REDEEM_DELAY
    {
        return Err(Error::InvalidInstruction.into());
    }
    config.protocol_fee_bps = protocol_fee_bps;
    config.exit_spread_bps = exit_spread_bps;
    config.util_max_bps = util_max_bps;
    config.withdraw_fee = withdraw_fee;
    config.redeem_delay_s = redeem_delay_s;
    Ok(())
}

/// 0 `InitConfig` (once, by the program's upgrade authority): `[admin
/// (s,w), config (w), vault_authority, vault (w), mint, token_program,
/// system_program, program_data]`, data `validator [32]` (zero = local
/// mode), then the settings of [`read_settings`]. `program_data` is the
/// program's ProgramData account, which names the upgrade authority: any
/// other signer could init a fresh deploy first and own its config.
pub fn init_config(
    program_id: &Address,
    accounts: &[AccountView],
    data: &mut Reader,
) -> ProgramResult {
    let [admin, config, vault_authority, vault, mint, token_program, _system, program_data, ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_upgrade_authority(program_id, program_data, admin)?;
    let validator = data.key()?;
    if *token_program.address() != pinocchio_token::ID || !mint.owned_by(&pinocchio_token::ID) {
        return Err(KitError::InvalidAccount.into());
    }
    let (config_address, bump) = Address::find_program_address(&[CONFIG_SEED], program_id);
    let (authority_address, authority_bump) =
        Address::find_program_address(&[VAULT_AUTHORITY_SEED], program_id);
    let (vault_address, vault_bump) = Address::find_program_address(&[VAULT_SEED], program_id);
    if *config.address() != config_address
        || *vault_authority.address() != authority_address
        || *vault.address() != vault_address
    {
        return Err(KitError::InvalidAccount.into());
    }
    let b = [bump];
    create_pda(
        admin,
        config,
        Config::LEN,
        program_id,
        &[Signer::from(&seeds!(CONFIG_SEED, &b))],
    )?;
    let vb = [vault_bump];
    create_pda(
        admin,
        vault,
        TOKEN_ACCOUNT_LEN,
        &pinocchio_token::ID,
        &[Signer::from(&seeds!(VAULT_SEED, &vb))],
    )?;
    InitializeAccount3::new(vault, mint, &authority_address).invoke()?;

    let state = init_header::<Config>(bytes_mut(config), bump)?;
    state.vault_authority_bump = authority_bump;
    state.vault_bump = vault_bump;
    state.admin = admin.address().to_bytes();
    state.mint = mint.address().to_bytes();
    state.vault = vault_address.to_bytes();
    state.validator = validator;
    read_settings(state, data)
}

fn load_config_as_admin<'a>(
    admin: &AccountView,
    config: &'a AccountView,
    program_id: &Address,
) -> Result<&'a mut Config, ProgramError> {
    let state = load_mut::<Config, 1>(config, &[CONFIG_SEED], program_id)?;
    if !admin.is_signer() || admin.address().to_bytes() != state.admin {
        return Err(Error::Unauthorized.into());
    }
    Ok(state)
}

/// 1 `SetRoles`: `[admin (s), config (w)]`, data `new_admin [32] (zero =
/// keep), guardian [32], reporter0 [32], reporter1 [32], keeper [32],
/// treasury [32]`, then the settings of [`read_settings`].
pub fn set_roles(
    program_id: &Address,
    accounts: &[AccountView],
    data: &mut Reader,
) -> ProgramResult {
    let [admin, config, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let state = load_config_as_admin(admin, config, program_id)?;
    let new_admin = data.key()?;
    let guardian = data.key()?;
    let reporters = [data.key()?, data.key()?];
    let keeper = data.key()?;
    let treasury = data.key()?;
    read_settings(state, data)?;
    if new_admin != [0; 32] {
        state.admin = new_admin;
    }
    state.guardian = guardian;
    state.reporters = reporters;
    state.keeper = keeper;
    state.treasury = treasury;
    Ok(())
}

/// 2 `SetPause`: `[signer (s), config (w)]`, data `flags u8`. The admin
/// sets the flags; the guardian can only add pause bits.
pub fn set_pause(
    program_id: &Address,
    accounts: &[AccountView],
    data: &mut Reader,
) -> ProgramResult {
    let [signer, config, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let flags = data.u8()?;
    let state = load_mut::<Config, 1>(config, &[CONFIG_SEED], program_id)?;
    let key = signer.address().to_bytes();
    if !signer.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if key == state.admin {
        state.pause = flags;
    } else if state.guardian != [0; 32] && key == state.guardian {
        state.pause |= flags;
    } else {
        return Err(Error::Unauthorized.into());
    }
    Ok(())
}

/// 31 `SetAsset`: `[admin (s), config (w)]`, data `asset u8, enabled u8,
/// settle_source u8, max_cap_bps u16, max_series_notional u64`.
pub fn set_asset(
    program_id: &Address,
    accounts: &[AccountView],
    data: &mut Reader,
) -> ProgramResult {
    let [admin, config, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let state = load_config_as_admin(admin, config, program_id)?;
    let asset = data.u8()? as usize;
    let enabled = data.u8()?;
    let settle_source = data.u8()?;
    let max_cap_bps = data.u16()?;
    let max_series_notional = data.u64()?;
    if asset >= MAX_ASSETS || enabled > 1 || max_cap_bps > 10_000 {
        return Err(Error::InvalidInstruction.into());
    }
    state.assets[asset] = AssetConfig {
        enabled,
        settle_source,
        max_cap_bps,
        _pad: [0; 4],
        max_series_notional,
    };
    Ok(())
}

/// Creates one singleton and, in rollup mode, delegates it after handing
/// it `lamports` to take along.
#[allow(clippy::too_many_arguments)]
fn create_singleton<T: Layout>(
    program_id: &Address,
    state: &Config,
    admin: &AccountView,
    view: &AccountView,
    seed: &[u8],
    system: &AccountView,
    tail: &[AccountView],
    lamports: u64,
) -> ProgramResult {
    let (address, bump) = Address::find_program_address(&[seed], program_id);
    if *view.address() != address {
        return Err(KitError::InvalidAccount.into());
    }
    let b = [bump];
    let pda_seeds = seeds!(seed, &b);
    let signer = Signer::from(&pda_seeds);
    create_pda(
        admin,
        view,
        T::LEN,
        program_id,
        core::slice::from_ref(&signer),
    )?;
    init_header::<T>(bytes_mut(view), bump)?;
    if state.rollup() {
        if lamports > 0 {
            Transfer {
                from: admin,
                to: view,
                lamports,
            }
            .invoke()?;
        }
        magicblock::delegate(
            program_id,
            view,
            &[seed],
            &signer,
            admin,
            system,
            &DelegationTail::parse(tail)?,
            &Address::new_from_array(state.validator),
        )?;
    }
    Ok(())
}

/// 3 `InitSingletons`: `[admin (s,w), config, checkpoint (w), pool (w),
/// series (w), system_program]`, then in rollup mode three delegation
/// tails (checkpoint, pool, series table), each `[buffer, record, metadata,
/// delegation_program, this_program]`.
pub fn init_singletons(program_id: &Address, accounts: &[AccountView]) -> ProgramResult {
    let [admin, config, checkpoint, pool, series, system, tails @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let state = load_config(config, program_id)?;
    if !admin.is_signer() || admin.address().to_bytes() != state.admin {
        return Err(Error::Unauthorized.into());
    }
    let tail = |index: usize| tails.get(index * DelegationTail::LEN..).unwrap_or(&[]);
    create_singleton::<Checkpoint>(
        program_id,
        state,
        admin,
        checkpoint,
        CHECKPOINT_SEED,
        system,
        tail(0),
        SPONSOR_LAMPORTS,
    )?;
    create_singleton::<Pool>(
        program_id,
        state,
        admin,
        pool,
        POOL_SEED,
        system,
        tail(1),
        0,
    )?;
    create_singleton::<SeriesTable>(
        program_id,
        state,
        admin,
        series,
        SERIES_SEED,
        system,
        tail(2),
        0,
    )
}
