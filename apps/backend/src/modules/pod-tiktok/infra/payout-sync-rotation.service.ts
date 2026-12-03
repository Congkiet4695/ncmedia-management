import { Injectable, Logger } from '@nestjs/common';
import { RedisService } from '../../../redis/redis.service';

/** Shop tối thiểu để xếp lượt — chỉ cần id. */
interface RotatableShop {
  id: string;
}

/**
 * PayoutSyncRotationService — thứ tự xử lý payout công bằng giữa các shop (LRU theo lần THỬ gần nhất).
 *
 * Vì sao cần: payout chạy SAU đồng bộ đơn, tuần tự, chỉ với thời gian còn lại của lượt cron. Trước đây
 * lượt nào cũng bắt đầu lại từ ĐẦU danh sách cố định (`organization_id`, `created_at`) ⇒ chỉ ~100 shop đầu
 * kịp chạy, shop phía sau KHÔNG BAO GIỜ tới lượt và ảnh chụp "On hold" (`pod_tiktok_unsettled_transactions`)
 * của chúng đứng yên nhiều ngày / nhiều tuần trong khi Dashboard vẫn cộng vào tổng.
 *
 * Cách làm: ghi mốc lần THỬ payout của từng shop vào Redis (cache điều phối, KHÔNG phải nguồn số liệu —
 * ADR-006); lượt sau xếp shop chưa thử / thử lâu nhất lên trước. Ghi cả khi shop lỗi để một shop hỏng
 * không chiếm đầu hàng mãi.
 *
 * Fail-soft: Redis lỗi ⇒ giữ nguyên thứ tự cũ (không chặn đồng bộ), chỉ log cảnh báo.
 */
@Injectable()
export class PayoutSyncRotationService {
  private readonly logger = new Logger(PayoutSyncRotationService.name);

  static readonly KEY_PREFIX = 'pod:tiktok:payout:last-attempt:';
  /** Đủ dài để không rơi mốc giữa các lượt; shop bị gỡ thì khoá tự hết hạn. */
  static readonly TTL_MS = 30 * 24 * 60 * 60 * 1000;

  constructor(private readonly redis: RedisService) {}

  /**
   * Xếp shop: chưa từng thử trước, rồi mốc thử cũ nhất trước. Cùng mốc ⇒ giữ thứ tự đầu vào (ổn định,
   * vẫn tôn trọng round-robin theo Organization của orchestrator). MỘT lệnh MGET cho cả danh sách.
   */
  async order<T extends RotatableShop>(shops: T[]): Promise<T[]> {
    if (shops.length <= 1) return shops;
    let values: Array<string | null>;
    try {
      values = await this.redis.client.mget(
        shops.map((shop) => `${PayoutSyncRotationService.KEY_PREFIX}${shop.id}`),
      );
    } catch (error) {
      this.logger.warn({
        module: 'pod-tiktok',
        operation: 'payout.rotation',
        msg: `Không đọc được mốc xoay vòng payout — giữ thứ tự mặc định: ${(error as Error).message}`,
      });
      return shops;
    }
    return shops
      .map((shop, index) => ({ shop, index, lastAttempt: this.toMillis(values[index]) }))
      .sort((a, b) => a.lastAttempt - b.lastAttempt || a.index - b.index)
      .map((entry) => entry.shop);
  }

  /** Ghi mốc vừa thử payout cho shop. Không ném lỗi. */
  async markAttempted(shopId: string, at: Date = new Date()): Promise<void> {
    try {
      await this.redis.client.set(
        `${PayoutSyncRotationService.KEY_PREFIX}${shopId}`,
        String(at.getTime()),
        'PX',
        PayoutSyncRotationService.TTL_MS,
      );
    } catch (error) {
      this.logger.warn({
        module: 'pod-tiktok',
        operation: 'payout.rotation',
        shopId,
        msg: `Không ghi được mốc xoay vòng payout: ${(error as Error).message}`,
      });
    }
  }

  /** Thiếu / hỏng ⇒ 0 (coi như chưa từng thử ⇒ ưu tiên). */
  private toMillis(value: string | null | undefined): number {
    const parsed = value ? Number(value) : NaN;
    return Number.isFinite(parsed) ? parsed : 0;
  }
}
