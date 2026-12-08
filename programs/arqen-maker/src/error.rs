use anchor_lang::prelude::*;

#[error_code]
pub enum MakerError {
    #[msg("Only the admin can do this")]
    NotAdmin,
    #[msg("Only the price keeper can do this")]
    NotKeeper,
    #[msg("Only the market's owner, the keeper or the admin can do this")]
    NotMarketOperator,
    #[msg("A setting is outside the allowed range")]
    BadParams,
    #[msg("The price is missing or zero")]
    BadPrice,
    #[msg("A live price needs at least two independent venues agreeing")]
    TooFewSources,
    #[msg("The price is too old to trade on")]
    StalePrice,
    #[msg("The price is too uncertain to trade on")]
    PriceUncertain,
    #[msg("The price moved too far from its recent average; new positions are paused until it settles")]
    PriceUnstable,
    #[msg("This market is paused for new positions")]
    MarketPaused,
    #[msg("Leverage is above what this market allows right now")]
    LeverageTooHigh,
    #[msg("Collateral is below the minimum")]
    CollateralTooSmall,
    #[msg("This position is larger than one position may be in this pool")]
    PositionTooLarge,
    #[msg("The market is full: open interest would pass its limit")]
    OpenInterestLimit,
    #[msg("The pool doesn't have enough free liquidity to cover this position's maximum payout")]
    InsufficientLiquidity,
    #[msg("Liquidity is reserved for open positions; withdraw less or wait for positions to close")]
    LiquidityReserved,
    #[msg("The first deposit is below the minimum")]
    DepositTooSmall,
    #[msg("Amount must be above zero")]
    ZeroAmount,
    #[msg("The position isn't below its maintenance margin")]
    NotLiquidatable,
    #[msg("Wrong collateral token")]
    WrongCollateral,
    #[msg("The pool has no value to price shares against")]
    EmptyPool,
    #[msg("Math overflow")]
    Overflow,
    #[msg("The price moved past your limit before the trade landed")]
    SlippageExceeded,
    #[msg("Too many traders are on this side right now; the other side is open")]
    SkewLimit,
    #[msg("The price is still live; emergency exit is only for a stopped price feed")]
    PriceNotStale,
    #[msg("This agent is paused")]
    AgentPaused,
    #[msg("Over the agent's per-trade limit")]
    AgentTradeLimit,
    #[msg("Over the agent's daily limit")]
    AgentDailyLimit,
    #[msg("Leverage above the agent's limit")]
    AgentLeverageLimit,
    #[msg("This agent's permission has expired")]
    AgentExpired,
    #[msg("This agent can't trade this market")]
    AgentMarketNotAllowed,
    #[msg("Only the wallet's owner can turn this agent back on")]
    OnlyOwnerResumesAgent,
    #[msg("Only the wallet's owner or its agent can do this")]
    NotOwnerOrAgent,
}
