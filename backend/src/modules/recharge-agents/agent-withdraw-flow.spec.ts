import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { RechargeAgent, RechargeAgentStatus } from '../../database/entities/recharge-agent.entity';
import { User } from '../../database/entities/user.entity';
import { Wallet } from '../../database/entities/wallet.entity';
import { WalletTransaction } from '../../database/entities/wallet-transaction.entity';
import { WithdrawRequest, WithdrawStatus } from '../../database/entities/withdraw-request.entity';
import { WalletService } from '../wallet/wallet.service';
import { RechargeAgentsService } from './recharge-agents.service';

function buildHarness() {
  const requester = {
    id: 'user-0001',
    publicId: '10001',
    username: 'cashout_user',
    displayName: 'Cashout User',
  } as User;
  const agentUser = {
    id: 'agent-user-0001',
    publicId: '20001',
    username: 'cashout_agent',
    displayName: 'Cashout Agent',
  } as User;
  const agent = {
    id: 'agent-0001',
    userId: agentUser.id,
    status: RechargeAgentStatus.ACTIVE,
    commissionBps: 250,
  } as RechargeAgent;
  const wallet = {
    userId: requester.id,
    diamonds: 500000,
    reservedDiamonds: 0,
    totalWithdrawn: 0,
  } as Wallet;
  const transactions: Array<Record<string, unknown>> = [];
  let currentRequest: WithdrawRequest | null = null;
  let nextId = 0;

  const manager = {
    findOne: async (entity: unknown, options?: any) => {
      if (entity === Wallet) return wallet;
      if (entity === User) {
        return options?.where?.id === agentUser.id ? agentUser : requester;
      }
      if (entity === WalletTransaction) {
        return transactions.find((row) =>
          row.userId === options?.where?.userId &&
          row.referenceType === options?.where?.referenceType &&
          row.referenceId === options?.where?.referenceId,
        ) || null;
      }
      if (entity === WithdrawRequest) {
        if (Array.isArray(options?.where)) {
          return options.where.some((condition: any) =>
            currentRequest &&
            condition.userId === currentRequest.userId &&
            condition.method === currentRequest.method &&
            condition.status === currentRequest.status,
          ) ? currentRequest : null;
        }
        return currentRequest;
      }
      return null;
    },
    create: (entity: unknown, values: Record<string, unknown>) => {
      if (entity === WithdrawRequest) {
        nextId += 1;
        currentRequest = {
          ...values,
          id: `withdraw-${nextId}`,
          createdAt: new Date('2026-11-30T20:00:00.000Z'),
          updatedAt: new Date('2026-11-30T20:00:00.000Z'),
        } as WithdrawRequest;
        return currentRequest;
      }
      if (entity === WalletTransaction) {
        const transaction = { ...values };
        transactions.push(transaction);
        return transaction;
      }
      return { ...values };
    },
    save: async (entity: any) => entity,
  };

  const dataSource = {
    getRepository: () => ({ findOne: async () => agent }),
    transaction: async (callback: (manager: any) => Promise<unknown>) => callback(manager),
  };
  const settingsRepo = { findOne: async () => null };
  const notificationDeliveries: Array<{ userId: string; type: string; title: string; body: string; data?: Record<string, unknown> }> = [];
  const notifications = {
    create: async () => undefined,
    notifyUser: async (userId: string, type: string, title: string, body: string, data?: Record<string, unknown>) => {
      notificationDeliveries.push({ userId, type, title, body, data });
      return { id: `notification-${notificationDeliveries.length}` };
    },
  };
  const walletService = Object.create(WalletService.prototype) as any;
  Object.assign(walletService, {
    settingsRepo,
    dataSource,
    usersRepo: {
      findOne: async () => requester,
      find: async () => [],
    },
    notifications,
    logger: { warn: () => undefined, error: () => undefined },
    hostTarget: undefined,
    promotions: undefined,
  });

  const agentService = Object.create(RechargeAgentsService.prototype) as any;
  Object.assign(agentService, {
    agentsRepo: { findOne: async () => agent },
    dataSource,
    notifications,
  });

  return { wallet, transactions, notificationDeliveries, walletService, agentService, get request(): any { return currentRequest; } };
}

describe('JEHO agent withdrawal end-to-end lifecycle', () => {
  it('holds diamonds at request, accepts, debits once after payment, and freezes the receipt', async () => {
    const h = buildHarness();
    const created = await h.walletService.requestWithdraw('user-0001', {
      diamonds: 200000,
      method: 'agent',
      agentId: 'agent-0001',
      payoutDetails: {},
    });

    assert.equal(created.status, WithdrawStatus.PENDING);
    // Legacy rows may have lost the normalized FK while retaining their
    // immutable payout assignment snapshot.
    h.request.agentId = null;
    assert.deepEqual(
      h.notificationDeliveries.map((notice) => notice.userId),
      ['user-0001', 'agent-user-0001'],
      'only the requester confirmation and the specifically selected agent may receive notifications; no admin/staff recipient',
    );
    const agentNotice = h.notificationDeliveries.find((notice) => notice.userId === 'agent-user-0001');
    assert.equal(agentNotice?.type, 'chat', 'agent receives a normal app notification, not Official News');
    assert.equal(agentNotice?.data?.action, 'agent_withdraw_request');
    assert.equal(agentNotice?.data?.officialNews, undefined);
    assert.equal(agentNotice?.data?.withdrawId, created.id);
    assert.equal(h.wallet.diamonds, 500000, 'request must not debit the wallet');
    assert.equal(h.wallet.reservedDiamonds, 200000, 'request must hold the requested diamonds');
    assert.equal(h.transactions.length, 0, 'request must not create a debit transaction');
    await assert.rejects(
      () => h.walletService.exchange('user-0001', { diamonds: 350000 }),
      /Insufficient available diamonds/,
      'reserved diamonds must not be exchangeable while the agent request is pending',
    );
    assert.equal(h.wallet.diamonds, 500000);
    assert.equal(h.wallet.reservedDiamonds, 200000);
    assert.equal(Number((created.payoutDetails as any).commissionFiat), 0.25);
    assert.equal(Number((created.payoutDetails as any).netPayoutFiat), 9.75);

    const accepted = await h.agentService.acceptWithdraw('agent-user-0001', created.id);
    assert.equal(accepted.status, WithdrawStatus.APPROVED);
    assert.equal(accepted.alreadyAccepted, false);
    assert.ok((h.request.payoutDetails as any).agentAcceptedAt);
    const acceptedNotice = h.notificationDeliveries.find((notice) => notice.data?.action === 'agent_withdraw_accepted');
    assert.equal(acceptedNotice?.type, 'chat');
    assert.equal(acceptedNotice?.data?.officialNews, undefined, 'acceptance must not create Official News');
    assert.equal(acceptedNotice?.data?.adminMessage, undefined, 'acceptance must not create Admin Messages');

    // Repeating the same action after a lost/slow response is safe and does
    // not create a second state transition or a false "accept failed" result.
    const acceptedRetry = await h.agentService.acceptWithdraw('agent-user-0001', created.id);
    assert.equal(acceptedRetry.status, WithdrawStatus.APPROVED);
    assert.equal(acceptedRetry.alreadyAccepted, true);

    const completed = await h.agentService.completeWithdraw('agent-user-0001', created.id, 'TX-REF-001');
    assert.equal(completed.status, WithdrawStatus.PAID);
    assert.equal(h.wallet.diamonds, 300000);
    assert.equal(h.wallet.reservedDiamonds, 0);
    assert.equal(h.wallet.totalWithdrawn, 200000);
    assert.equal(h.transactions.length, 1);
    assert.equal(h.transactions[0].amount, -200000);
    assert.equal(h.transactions[0].referenceType, 'agent_withdraw_complete');
    assert.equal((h.request.payoutDetails as any).receiptSnapshot.paymentReference, 'TX-REF-001');
    assert.equal((h.request.payoutDetails as any).receiptSnapshot.userName, 'Cashout User');
    assert.ok((h.request.payoutDetails as any).receiptSnapshot.receiptNumber);
    const paidNotice = h.notificationDeliveries.find((notice) => notice.data?.action === 'agent_withdraw_paid');
    assert.equal(paidNotice?.type, 'chat');
    assert.equal(paidNotice?.data?.officialNews, undefined, 'payment confirmation must not create Official News');
    assert.equal(paidNotice?.data?.adminMessage, undefined, 'payment confirmation must not create Admin Messages');

    const completedRetry = await h.agentService.completeWithdraw('agent-user-0001', created.id);
    assert.equal(completedRetry.status, WithdrawStatus.PAID);
    assert.equal(completedRetry.alreadyPaid, true,
      'a retry after a committed payment returns success without charging again');
    assert.equal(h.transactions.length, 1);
    assert.equal(h.wallet.diamonds, 300000);
  });

  it('releases the hold on agent rejection without changing the diamond balance', async () => {
    const h = buildHarness();
    const created = await h.walletService.requestWithdraw('user-0001', {
      diamonds: 200000,
      method: 'agent',
      agentId: 'agent-0001',
      payoutDetails: {},
    });
    h.request.agentId = null;
    delete (h.request.payoutDetails as any).agentId;
    const rejected = await h.agentService.rejectWithdraw('agent-user-0001', created.id, 'تعذر الدفع');

    assert.equal(rejected.status, WithdrawStatus.REJECTED);
    assert.equal(h.wallet.diamonds, 500000);
    assert.equal(h.wallet.reservedDiamonds, 0);
    assert.equal(h.wallet.totalWithdrawn, 0);
    assert.equal(h.transactions.length, 0);
    const rejectedNotice = h.notificationDeliveries.find((notice) => notice.data?.action === 'agent_withdraw_rejected');
    assert.equal(rejectedNotice?.type, 'chat');
    assert.equal(rejectedNotice?.data?.officialNews, undefined, 'rejection must not create Official News');
    assert.equal(rejectedNotice?.data?.adminMessage, undefined, 'rejection must not create Admin Messages');
  });
});


describe('JEHO agent withdrawal detail lookup', () => {
  it('falls back to the legacy assigned-agent snapshot when the normalized agent FK is stale', async () => {
    const requester = {
      id: 'requester-1',
      publicId: '10001',
      username: 'requester',
      displayName: 'Requester',
    } as User;
    const agentUser = {
      id: 'agent-user-1',
      publicId: '20001',
      username: 'agent',
      displayName: 'Agent',
    } as User;
    const assignedAgent = {
      id: 'agent-current',
      userId: agentUser.id,
      user: agentUser,
    } as RechargeAgent;
    const createdAt = new Date('2026-12-01T10:00:00.000Z');
    const req = {
      id: 'withdraw-legacy-1',
      method: 'agent',
      status: WithdrawStatus.PENDING,
      userId: requester.id,
      user: requester,
      agentId: 'stale-agent-fk',
      diamonds: 10000,
      amountFiat: 10,
      currency: 'USD',
      payoutDetails: { agentUserId: agentUser.id },
      createdAt,
      updatedAt: createdAt,
      adminNote: null,
    } as unknown as WithdrawRequest;

    const service = Object.create(RechargeAgentsService.prototype) as any;
    service.withdrawRepo = { findOne: async () => req };
    service.agentsRepo = {
      findOne: async (options: any) => {
        if (options?.where?.id === 'stale-agent-fk') return null;
        if (Array.isArray(options?.where) &&
            options.where.some((condition: any) => condition.userId === agentUser.id)) {
          return assignedAgent;
        }
        return null;
      },
    };
    service.dataSource = {
      getRepository: () => ({ findOne: async () => agentUser }),
    };

    const details = await service.getUserWithdrawDetails(agentUser.id, req.id);
    assert.equal(details.id, req.id);
    assert.equal(details.agent?.id, agentUser.id);
    assert.equal(details.conversationTargetUserId, agentUser.id);
  });
});
