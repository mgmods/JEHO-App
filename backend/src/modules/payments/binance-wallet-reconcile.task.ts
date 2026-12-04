import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PaymentsService } from './payments.service';

@Injectable()
export class BinanceWalletReconcileTask implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BinanceWalletReconcileTask.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly paymentsService: PaymentsService) {}

  onModuleInit() {
    this.timer = setInterval(() => {
      // A slow Binance/API/database pass must never overlap the next interval.
      if (this.running) return;
      this.running = true;
      void this.paymentsService
        .reconcileBinanceWalletDeposits()
        .catch((err) =>
          this.logger.warn(`Scheduled deposit reconcile failed: ${(err as Error).message}`),
        )
        .finally(() => {
          this.running = false;
        });
    }, 30_000);
    this.logger.log('Binance wallet deposit reconcile interval started (30s)');
  }

  onModuleDestroy() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
