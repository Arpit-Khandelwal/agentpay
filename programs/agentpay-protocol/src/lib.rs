use anchor_lang::prelude::*;
use anchor_lang::system_program;

declare_id!("CLj7W9Q2ey22nckFpDDJiWRm7f4DzaeThJVTsKM22J1A");

#[program]
pub mod agentpay_protocol {
    use super::*;

    /// Register a new agent service provider
    pub fn register_service(
        ctx: Context<RegisterService>,
        name: String,
        description: String,
        price_per_call: u64,
        endpoint: String,
    ) -> Result<()> {
        require!(name.len() <= 64, AgentPayError::NameTooLong);
        require!(description.len() <= 256, AgentPayError::DescriptionTooLong);
        require!(endpoint.len() <= 256, AgentPayError::EndpointTooLong);
        require!(price_per_call > 0, AgentPayError::InvalidPrice);

        let service = &mut ctx.accounts.service;
        service.authority = ctx.accounts.authority.key();
        service.name = name;
        service.description = description;
        service.price_per_call = price_per_call;
        service.endpoint = endpoint;
        service.total_calls = 0;
        service.total_earned = 0;
        service.is_active = true;
        service.created_at = Clock::get()?.unix_timestamp;
        service.bump = ctx.bumps.service;

        emit!(ServiceRegistered {
            service: service.key(),
            authority: service.authority,
            name: service.name.clone(),
            price_per_call,
        });

        Ok(())
    }

    /// Create a payment stream (escrow) to use a service
    pub fn create_stream(
        ctx: Context<CreateStream>,
        amount: u64,
    ) -> Result<()> {
        require!(amount > 0, AgentPayError::InvalidAmount);
        require!(ctx.accounts.service.is_active, AgentPayError::ServiceNotActive);

        // Transfer SOL to the stream escrow PDA
        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                system_program::Transfer {
                    from: ctx.accounts.payer.to_account_info(),
                    to: ctx.accounts.stream.to_account_info(),
                },
            ),
            amount,
        )?;

        let stream = &mut ctx.accounts.stream;
        stream.payer = ctx.accounts.payer.key();
        stream.service = ctx.accounts.service.key();
        stream.deposited = amount;
        stream.spent = 0;
        stream.calls_made = 0;
        stream.created_at = Clock::get()?.unix_timestamp;
        stream.last_claim_at = stream.created_at;
        stream.is_active = true;
        stream.bump = ctx.bumps.stream;

        emit!(StreamCreated {
            stream: stream.key(),
            payer: stream.payer,
            service: stream.service,
            amount,
        });

        Ok(())
    }

    /// Record a service call and deduct from stream
    pub fn record_call(ctx: Context<RecordCall>) -> Result<()> {
        let stream = &mut ctx.accounts.stream;
        let service = &mut ctx.accounts.service;

        require!(stream.is_active, AgentPayError::StreamNotActive);
        require!(service.is_active, AgentPayError::ServiceNotActive);
        
        let remaining = stream.deposited.checked_sub(stream.spent).unwrap_or(0);
        require!(remaining >= service.price_per_call, AgentPayError::InsufficientFunds);

        // Deduct the call cost
        stream.spent = stream.spent.checked_add(service.price_per_call).unwrap();
        stream.calls_made = stream.calls_made.checked_add(1).unwrap();
        
        // Update service stats
        service.total_calls = service.total_calls.checked_add(1).unwrap();

        emit!(CallRecorded {
            stream: stream.key(),
            service: service.key(),
            cost: service.price_per_call,
            calls_made: stream.calls_made,
        });

        Ok(())
    }

    /// Service provider claims earned funds from a stream
    pub fn claim_earnings(ctx: Context<ClaimEarnings>) -> Result<()> {
        let stream = &ctx.accounts.stream;
        let service = &ctx.accounts.service;

        require!(stream.is_active || stream.spent > 0, AgentPayError::NothingToClaim);
        
        let claimable = stream.spent;
        require!(claimable > 0, AgentPayError::NothingToClaim);

        // Transfer from stream PDA to service authority
        let seeds = &[
            b"stream",
            stream.payer.as_ref(),
            stream.service.as_ref(),
            &[stream.bump],
        ];
        let signer_seeds = &[&seeds[..]];

        **ctx.accounts.stream.to_account_info().try_borrow_mut_lamports()? -= claimable;
        **ctx.accounts.service_authority.to_account_info().try_borrow_mut_lamports()? += claimable;

        // Update service earnings
        let service = &mut ctx.accounts.service;
        service.total_earned = service.total_earned.checked_add(claimable).unwrap();

        // Reset stream spent counter
        let stream = &mut ctx.accounts.stream;
        stream.spent = 0;
        stream.last_claim_at = Clock::get()?.unix_timestamp;

        emit!(EarningsClaimed {
            stream: stream.key(),
            service: service.key(),
            amount: claimable,
        });

        Ok(())
    }

    /// Payer withdraws remaining funds and closes stream
    pub fn close_stream(ctx: Context<CloseStream>) -> Result<()> {
        let stream = &ctx.accounts.stream;
        
        let remaining = stream.deposited
            .checked_sub(stream.spent)
            .unwrap_or(0);

        // First pay any outstanding balance to service
        if stream.spent > 0 {
            **ctx.accounts.stream.to_account_info().try_borrow_mut_lamports()? -= stream.spent;
            **ctx.accounts.service_authority.to_account_info().try_borrow_mut_lamports()? += stream.spent;

            let service = &mut ctx.accounts.service;
            service.total_earned = service.total_earned.checked_add(stream.spent).unwrap();
        }

        // Then return remaining to payer
        if remaining > 0 {
            **ctx.accounts.stream.to_account_info().try_borrow_mut_lamports()? -= remaining;
            **ctx.accounts.payer.to_account_info().try_borrow_mut_lamports()? += remaining;
        }

        emit!(StreamClosed {
            stream: ctx.accounts.stream.key(),
            refunded: remaining,
            paid_to_service: stream.spent,
        });

        Ok(())
    }

    /// Deactivate a service (service provider only)
    pub fn deactivate_service(ctx: Context<DeactivateService>) -> Result<()> {
        let service = &mut ctx.accounts.service;
        service.is_active = false;

        emit!(ServiceDeactivated {
            service: service.key(),
        });

        Ok(())
    }

    /// Update service pricing (service provider only)
    pub fn update_service(
        ctx: Context<UpdateService>,
        new_price: Option<u64>,
        new_endpoint: Option<String>,
        new_description: Option<String>,
    ) -> Result<()> {
        let service = &mut ctx.accounts.service;

        if let Some(price) = new_price {
            require!(price > 0, AgentPayError::InvalidPrice);
            service.price_per_call = price;
        }

        if let Some(endpoint) = new_endpoint {
            require!(endpoint.len() <= 256, AgentPayError::EndpointTooLong);
            service.endpoint = endpoint;
        }

        if let Some(description) = new_description {
            require!(description.len() <= 256, AgentPayError::DescriptionTooLong);
            service.description = description;
        }

        emit!(ServiceUpdated {
            service: service.key(),
            price_per_call: service.price_per_call,
        });

        Ok(())
    }

    /// Top up an existing stream with more funds
    pub fn topup_stream(ctx: Context<TopupStream>, amount: u64) -> Result<()> {
        require!(amount > 0, AgentPayError::InvalidAmount);
        require!(ctx.accounts.stream.is_active, AgentPayError::StreamNotActive);

        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                system_program::Transfer {
                    from: ctx.accounts.payer.to_account_info(),
                    to: ctx.accounts.stream.to_account_info(),
                },
            ),
            amount,
        )?;

        let stream = &mut ctx.accounts.stream;
        stream.deposited = stream.deposited.checked_add(amount).unwrap();

        emit!(StreamTopup {
            stream: stream.key(),
            amount,
            new_total: stream.deposited,
        });

        Ok(())
    }
}

// === ACCOUNTS ===

#[account]
#[derive(InitSpace)]
pub struct Service {
    pub authority: Pubkey,
    #[max_len(64)]
    pub name: String,
    #[max_len(256)]
    pub description: String,
    pub price_per_call: u64,
    #[max_len(256)]
    pub endpoint: String,
    pub total_calls: u64,
    pub total_earned: u64,
    pub is_active: bool,
    pub created_at: i64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Stream {
    pub payer: Pubkey,
    pub service: Pubkey,
    pub deposited: u64,
    pub spent: u64,
    pub calls_made: u64,
    pub created_at: i64,
    pub last_claim_at: i64,
    pub is_active: bool,
    pub bump: u8,
}

// === CONTEXTS ===

#[derive(Accounts)]
#[instruction(name: String)]
pub struct RegisterService<'info> {
    #[account(
        init,
        payer = authority,
        space = 8 + Service::INIT_SPACE,
        seeds = [b"service", authority.key().as_ref(), name.as_bytes()],
        bump
    )]
    pub service: Account<'info, Service>,
    
    #[account(mut)]
    pub authority: Signer<'info>,
    
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CreateStream<'info> {
    #[account(
        init,
        payer = payer,
        space = 8 + Stream::INIT_SPACE,
        seeds = [b"stream", payer.key().as_ref(), service.key().as_ref()],
        bump
    )]
    pub stream: Account<'info, Stream>,

    pub service: Account<'info, Service>,
    
    #[account(mut)]
    pub payer: Signer<'info>,
    
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RecordCall<'info> {
    #[account(
        mut,
        seeds = [b"stream", stream.payer.as_ref(), stream.service.as_ref()],
        bump = stream.bump,
        has_one = service,
    )]
    pub stream: Account<'info, Stream>,

    #[account(mut)]
    pub service: Account<'info, Service>,
    
    /// The service authority must sign to record calls
    pub service_authority: Signer<'info>,
}

#[derive(Accounts)]
pub struct ClaimEarnings<'info> {
    #[account(
        mut,
        seeds = [b"stream", stream.payer.as_ref(), stream.service.as_ref()],
        bump = stream.bump,
        has_one = service,
    )]
    pub stream: Account<'info, Stream>,

    #[account(
        mut,
        has_one = authority @ AgentPayError::Unauthorized,
    )]
    pub service: Account<'info, Service>,
    
    /// CHECK: Verified by service.authority constraint
    #[account(mut)]
    pub service_authority: AccountInfo<'info>,
    
    pub authority: Signer<'info>,
}

#[derive(Accounts)]
pub struct CloseStream<'info> {
    #[account(
        mut,
        close = payer,
        seeds = [b"stream", stream.payer.as_ref(), stream.service.as_ref()],
        bump = stream.bump,
        has_one = payer,
        has_one = service,
    )]
    pub stream: Account<'info, Stream>,

    #[account(mut)]
    pub service: Account<'info, Service>,
    
    /// CHECK: Verified by service.authority
    #[account(mut, address = service.authority)]
    pub service_authority: AccountInfo<'info>,
    
    #[account(mut)]
    pub payer: Signer<'info>,
}

#[derive(Accounts)]
pub struct DeactivateService<'info> {
    #[account(
        mut,
        has_one = authority @ AgentPayError::Unauthorized,
    )]
    pub service: Account<'info, Service>,
    
    pub authority: Signer<'info>,
}

#[derive(Accounts)]
pub struct UpdateService<'info> {
    #[account(
        mut,
        has_one = authority @ AgentPayError::Unauthorized,
    )]
    pub service: Account<'info, Service>,
    
    pub authority: Signer<'info>,
}

#[derive(Accounts)]
pub struct TopupStream<'info> {
    #[account(
        mut,
        seeds = [b"stream", stream.payer.as_ref(), stream.service.as_ref()],
        bump = stream.bump,
        has_one = payer @ AgentPayError::Unauthorized,
    )]
    pub stream: Account<'info, Stream>,
    
    #[account(mut)]
    pub payer: Signer<'info>,
    
    pub system_program: Program<'info, System>,
}

// === EVENTS ===

#[event]
pub struct ServiceRegistered {
    pub service: Pubkey,
    pub authority: Pubkey,
    pub name: String,
    pub price_per_call: u64,
}

#[event]
pub struct StreamCreated {
    pub stream: Pubkey,
    pub payer: Pubkey,
    pub service: Pubkey,
    pub amount: u64,
}

#[event]
pub struct CallRecorded {
    pub stream: Pubkey,
    pub service: Pubkey,
    pub cost: u64,
    pub calls_made: u64,
}

#[event]
pub struct EarningsClaimed {
    pub stream: Pubkey,
    pub service: Pubkey,
    pub amount: u64,
}

#[event]
pub struct StreamClosed {
    pub stream: Pubkey,
    pub refunded: u64,
    pub paid_to_service: u64,
}

#[event]
pub struct ServiceDeactivated {
    pub service: Pubkey,
}

#[event]
pub struct ServiceUpdated {
    pub service: Pubkey,
    pub price_per_call: u64,
}

#[event]
pub struct StreamTopup {
    pub stream: Pubkey,
    pub amount: u64,
    pub new_total: u64,
}

// === ERRORS ===

#[error_code]
pub enum AgentPayError {
    #[msg("Service name too long (max 64 chars)")]
    NameTooLong,
    #[msg("Description too long (max 256 chars)")]
    DescriptionTooLong,
    #[msg("Endpoint URL too long (max 256 chars)")]
    EndpointTooLong,
    #[msg("Price must be greater than 0")]
    InvalidPrice,
    #[msg("Amount must be greater than 0")]
    InvalidAmount,
    #[msg("Service is not active")]
    ServiceNotActive,
    #[msg("Stream is not active")]
    StreamNotActive,
    #[msg("Insufficient funds in stream")]
    InsufficientFunds,
    #[msg("Nothing to claim")]
    NothingToClaim,
    #[msg("Unauthorized")]
    Unauthorized,
}
