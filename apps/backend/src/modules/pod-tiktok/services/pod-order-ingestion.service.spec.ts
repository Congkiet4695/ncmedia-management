import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../database/prisma.service';
import { PodOrderMapper } from '../mappers/pod-order.mapper';
import { PodOrderRepository } from '../repositories/pod-order.repository';
import { TiktokEncryptionService } from './tiktok-encryption.service';
import { PodOrderIngestionService, IngestionContext } from './pod-order-ingestion.service';
import { TiktokOrder } from '../types/tiktok-order.types';
import { callArg } from '../../../testing/mock-call.util';
import { NotificationOutboxService } from '../../notification/services/notification-outbox.service';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const ACCOUNT_ID = '22222222-2222-2222-2222-222222222222';
const SHOP_ID = '33333333-3333-3333-3333-333333333333';

const CTX: IngestionContext = {
  organizationId: ORG_ID,
  accountId: ACCOUNT_ID,
  shopId: SHOP_ID,
  source: 'CRON',
};

const encryptionStub = {
  encrypt: (value: string) => `v1.${Buffer.from(value, 'utf8').toString('base64')}`,
} as unknown as TiktokEncryptionService;

function buildOrder(
  id: string,
  updateTime: number,
  overrides: Partial<TiktokOrder> = {},
): TiktokOrder {
  return {
    id,
    status: 'AWAITING_SHIPMENT',
    create_time: 1619611561,
    update_time: updateTime,
    payment: { currency: 'USD', total_amount: '100' },
    line_items: [
      {
        id: `${id}-item-1`,
        sku_id: 'sku-1',
        product_name: 'T-Shirt',
        package_status: 'TO_FULFILL',
        sale_price: '50',
      },
    ],
    packages: [{ id: `${id}-pkg-1` }],
    ...overrides,
  };
}

describe('PodOrderIngestionService — Compare Logic', () => {
  let service: PodOrderIngestionService;
  let prisma: { $transaction: jest.Mock };
  let repo: {
    findSnapshotsByTiktokOrderIds: jest.Mock;
    findItemHashesByOrderIds: jest.Mock;
    createOrder: jest.Mock;
    updateOrder: jest.Mock;
    touchLastSynced: jest.Mock;
    upsertItem: jest.Mock;
    upsertPackages: jest.Mock;
    findNotificationContext: jest.Mock;
  };
  let mapper: PodOrderMapper;
  let outbox: { isEnabled: jest.Mock; enqueueInTransaction: jest.Mock; kick: jest.Mock };

  beforeEach(() => {
    prisma = { $transaction: jest.fn((cb: (tx: unknown) => unknown) => cb({})) };
    repo = {
      findSnapshotsByTiktokOrderIds: jest.fn().mockResolvedValue(new Map()),
      findItemHashesByOrderIds: jest.fn().mockResolvedValue(new Map()),
      createOrder: jest.fn().mockResolvedValue({ id: 'new-order-uuid' }),
      updateOrder: jest.fn().mockResolvedValue(undefined),
      touchLastSynced: jest.fn().mockResolvedValue(undefined),
      upsertItem: jest.fn().mockResolvedValue(undefined),
      upsertPackages: jest.fn().mockResolvedValue(undefined),
      findNotificationContext: jest.fn().mockResolvedValue({
        sellerName: 'Nguyễn Minh Chinh',
        accountName: 'AZ_VTR_31',
        shopName: 'AZ Shop',
        fulfillmentProvider: 'Mango US',
      }),
    };
    // Mặc định tổ chức CHƯA bật Telegram — các test cũ không bị ảnh hưởng.
    outbox = {
      isEnabled: jest.fn().mockResolvedValue(false),
      enqueueInTransaction: jest.fn().mockResolvedValue(1),
      kick: jest.fn(),
    };
    mapper = new PodOrderMapper(encryptionStub);
    service = new PodOrderIngestionService(
      prisma as unknown as PrismaService,
      repo as unknown as PodOrderRepository,
      mapper,
      outbox as unknown as NotificationOutboxService,
    );
  });

  /** Snapshot của đơn đã tồn tại trong DB. */
  function snapshotOf(order: TiktokOrder, overrides: Partial<Record<string, unknown>> = {}) {
    return new Map([
      [
        order.id,
        {
          id: 'existing-uuid',
          tiktokOrderId: order.id,
          status: order.status,
          tiktokUpdateTime: BigInt(order.update_time),
          payloadHash: mapper.hashOrder(order),
          recipientMasked: false,
          syncVersion: 1,
          ...overrides,
        },
      ],
    ]);
  }

  describe('CREATE — đơn chưa tồn tại', () => {
    it('tạo mới đơn + item + package', async () => {
      const result = await service.ingestBatch([buildOrder('order-1', 1000)], CTX);

      expect(result.created).toBe(1);
      expect(result.updated).toBe(0);
      expect(result.skipped).toBe(0);
      expect(repo.createOrder).toHaveBeenCalledTimes(1);
      expect(repo.upsertItem).toHaveBeenCalledTimes(1);
      expect(repo.upsertPackages).toHaveBeenCalledTimes(1);
    });

    it('gắn đúng tenant/account/shop và nguồn ghi', async () => {
      await service.ingestBatch([buildOrder('order-1', 1000)], CTX);
      const data = callArg<Record<string, unknown>>(repo.createOrder, 0, 1);
      expect(data.organizationId).toBe(ORG_ID);
      expect(data.accountId).toBe(ACCOUNT_ID);
      expect(data.shopId).toBe(SHOP_ID);
      expect(data.syncSource).toBe('CRON');
      expect(data.syncVersion).toBe(0);
    });

    it('trả về maxUpdateTime lớn nhất của lô (phục vụ watermark)', async () => {
      const result = await service.ingestBatch(
        [buildOrder('a', 1000), buildOrder('b', 5000), buildOrder('c', 3000)],
        CTX,
      );
      expect(result.maxUpdateTime).toBe(5000n);
      expect(result.created).toBe(3);
    });
  });

  describe('UPDATE — đơn đã tồn tại và có thay đổi', () => {
    it('update_time mới hơn → UPDATE', async () => {
      const old = buildOrder('order-1', 1000);
      repo.findSnapshotsByTiktokOrderIds.mockResolvedValue(snapshotOf(old));

      const result = await service.ingestBatch([buildOrder('order-1', 2000)], CTX);

      expect(result.updated).toBe(1);
      expect(result.created).toBe(0);
      expect(result.skipped).toBe(0);
      expect(repo.updateOrder).toHaveBeenCalledTimes(1);
    });

    it('update_time không đổi nhưng NỘI DUNG đổi → vẫn UPDATE (lưới an toàn)', async () => {
      const old = buildOrder('order-1', 1000);
      repo.findSnapshotsByTiktokOrderIds.mockResolvedValue(snapshotOf(old));

      const changed = buildOrder('order-1', 1000, { status: 'IN_TRANSIT' });
      const result = await service.ingestBatch([changed], CTX);

      expect(result.updated).toBe(1);
      expect(result.skipped).toBe(0);
    });

    it('tăng syncVersion mỗi lần cập nhật', async () => {
      const old = buildOrder('order-1', 1000);
      repo.findSnapshotsByTiktokOrderIds.mockResolvedValue(snapshotOf(old));
      await service.ingestBatch([buildOrder('order-1', 2000)], CTX);

      const patch = callArg<Record<string, unknown>>(repo.updateOrder, 0, 2);
      expect(patch.syncVersion).toEqual({ increment: 1 });
    });

    it('chỉ ghi item có hash thay đổi (không update item không đổi)', async () => {
      const old = buildOrder('order-1', 1000);
      repo.findSnapshotsByTiktokOrderIds.mockResolvedValue(snapshotOf(old));
      // Item hiện tại có hash trùng với item sắp ghi ⇒ phải bỏ qua.
      repo.findItemHashesByOrderIds.mockResolvedValue(
        new Map([
          [
            'existing-uuid',
            new Map([[old.line_items![0].id, mapper.hashItem(old.line_items![0])]]),
          ],
        ]),
      );

      await service.ingestBatch([buildOrder('order-1', 2000)], CTX);
      expect(repo.upsertItem).not.toHaveBeenCalled();
    });

    it('ghi item khi nội dung item thay đổi', async () => {
      const old = buildOrder('order-1', 1000);
      repo.findSnapshotsByTiktokOrderIds.mockResolvedValue(snapshotOf(old));
      repo.findItemHashesByOrderIds.mockResolvedValue(
        new Map([['existing-uuid', new Map([[old.line_items![0].id, 'hash-cu-khac']])]]),
      );

      await service.ingestBatch([buildOrder('order-1', 2000)], CTX);
      expect(repo.upsertItem).toHaveBeenCalledTimes(1);
    });

    it('🔴 KHÔNG ghi đè PII thật bằng dữ liệu đã bị TikTok che', async () => {
      const withAddress = buildOrder('order-1', 1000, {
        recipient_address: { name: 'David Kong', phone_number: '213-555-1234', region_code: 'US' },
      });
      repo.findSnapshotsByTiktokOrderIds.mockResolvedValue(
        snapshotOf(withAddress, { recipientMasked: false }),
      );

      const maskedNow = buildOrder('order-1', 2000, {
        recipient_address: { name: '****', phone_number: '***', region_code: 'US' },
      });
      await service.ingestBatch([maskedNow], CTX);

      const patch = callArg<Record<string, unknown>>(repo.updateOrder, 0, 2);
      expect(patch.recipientEnc).toBeUndefined();
      expect(patch.recipientPostalCode).toBeUndefined();
      expect(patch.recipientRegionCode).toBeUndefined();
      expect(patch.recipientMasked).toBe(true);
    });

    it('vẫn ghi recipient khi dữ liệu KHÔNG bị che', async () => {
      const old = buildOrder('order-1', 1000, {
        recipient_address: { name: 'David Kong', region_code: 'US', postal_code: '95110' },
      });
      repo.findSnapshotsByTiktokOrderIds.mockResolvedValue(snapshotOf(old));

      await service.ingestBatch(
        [
          buildOrder('order-1', 2000, {
            recipient_address: { name: 'David Kong Jr', region_code: 'US', postal_code: '95111' },
          }),
        ],
        CTX,
      );

      const patch = callArg<Record<string, unknown>>(repo.updateOrder, 0, 2);
      expect(patch.recipientEnc).toBeDefined();
      expect(patch.recipientPostalCode).toBe('95111');
    });
  });

  describe('SKIP — đơn không thay đổi', () => {
    it('cùng update_time và cùng hash → SKIP, không ghi DB', async () => {
      const order = buildOrder('order-1', 1000);
      repo.findSnapshotsByTiktokOrderIds.mockResolvedValue(snapshotOf(order));

      const result = await service.ingestBatch([order], CTX);

      expect(result.skipped).toBe(1);
      expect(result.created).toBe(0);
      expect(result.updated).toBe(0);
      expect(repo.createOrder).not.toHaveBeenCalled();
      expect(repo.updateOrder).not.toHaveBeenCalled();
      expect(repo.upsertItem).not.toHaveBeenCalled();
    });

    it('chỉ chạm last_synced_at bằng MỘT lệnh updateMany cho cả lô', async () => {
      const a = buildOrder('a', 1000);
      const b = buildOrder('b', 1000);
      const snapshots = new Map([...snapshotOf(a), ...snapshotOf(b)]);
      repo.findSnapshotsByTiktokOrderIds.mockResolvedValue(snapshots);

      await service.ingestBatch([a, b], CTX);

      expect(repo.touchLastSynced).toHaveBeenCalledTimes(1);
      expect(repo.touchLastSynced).toHaveBeenCalledWith(['a', 'b'], ORG_ID, expect.any(Date));
    });

    it('chạy lại 3 lần cùng payload → chỉ tạo 1 lần, sau đó SKIP (idempotent)', async () => {
      const order = buildOrder('order-1', 1000);

      const first = await service.ingestBatch([order], CTX);
      expect(first.created).toBe(1);

      repo.findSnapshotsByTiktokOrderIds.mockResolvedValue(snapshotOf(order));
      const second = await service.ingestBatch([order], CTX);
      const third = await service.ingestBatch([order], CTX);

      expect(second.skipped).toBe(1);
      expect(third.skipped).toBe(1);
      expect(repo.createOrder).toHaveBeenCalledTimes(1);
    });

    it('force = true → ghi đè kể cả khi không đổi', async () => {
      const order = buildOrder('order-1', 1000);
      repo.findSnapshotsByTiktokOrderIds.mockResolvedValue(snapshotOf(order));

      const result = await service.ingestBatch([order], { ...CTX, force: true });

      expect(result.updated).toBe(1);
      expect(result.skipped).toBe(0);
    });
  });

  describe('Duplicate Order — race condition', () => {
    it('INSERT gặp UNIQUE conflict → tự chuyển sang UPDATE, không tính lỗi', async () => {
      const order = buildOrder('order-1', 1000);
      // Lần đầu chưa thấy đơn; khi INSERT thì bị trùng; lần tra sau đã thấy.
      repo.findSnapshotsByTiktokOrderIds
        .mockResolvedValueOnce(new Map())
        .mockResolvedValueOnce(snapshotOf(order));
      repo.createOrder.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: '6.0.0',
        }),
      );

      const result = await service.ingestBatch([order], CTX);

      expect(result.updated).toBe(1);
      expect(result.failed).toBe(0);
      expect(repo.updateOrder).toHaveBeenCalledTimes(1);
    });

    it('lỗi DB khác → tính failed, KHÔNG làm hỏng cả lô', async () => {
      repo.createOrder
        .mockRejectedValueOnce(new Error('DB connection lost'))
        .mockResolvedValueOnce({ id: 'ok-uuid' });

      const result = await service.ingestBatch([buildOrder('a', 1000), buildOrder('b', 2000)], CTX);

      expect(result.failed).toBe(1);
      expect(result.created).toBe(1);
    });
  });

  it('lô rỗng → không gọi DB', async () => {
    const result = await service.ingestBatch([], CTX);
    expect(result.total).toBe(0);
    expect(repo.findSnapshotsByTiktokOrderIds).not.toHaveBeenCalled();
  });

  it('đọc snapshot bằng MỘT query cho cả lô (chống N+1)', async () => {
    await service.ingestBatch([buildOrder('a', 1), buildOrder('b', 2), buildOrder('c', 3)], CTX);
    expect(repo.findSnapshotsByTiktokOrderIds).toHaveBeenCalledTimes(1);
    expect(repo.findSnapshotsByTiktokOrderIds).toHaveBeenCalledWith(ORG_ID, ['a', 'b', 'c']);
  });

  describe('Thông báo NEW ORDER (outbox)', () => {
    type EnqueueCall = [unknown, Array<{ entityId: string; payload: Record<string, unknown> }>];
    const calls = () => outbox.enqueueInTransaction.mock.calls as EnqueueCall[];

    beforeEach(() => outbox.isEnabled.mockResolvedValue(true));

    it('TEST 1 — đơn mới ⇒ ghi đúng MỘT sự kiện ORDER_CREATED trong CÙNG transaction tạo đơn', async () => {
      const txClient = { marker: 'tx' };
      prisma.$transaction.mockImplementation((cb: (tx: unknown) => unknown) => cb(txClient));

      await service.ingestBatch([buildOrder('A', 100)], CTX);

      expect(calls()).toHaveLength(1);
      const [tx, events] = calls()[0];
      expect(tx).toBe(txClient);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        organizationId: ORG_ID,
        eventType: 'ORDER_CREATED',
        entityType: 'POD_ORDER',
        entityId: 'new-order-uuid',
      });
      expect(events[0].payload).toMatchObject({
        tiktokOrderId: 'A',
        sellerName: 'Nguyễn Minh Chinh',
        shopName: 'AZ Shop',
        accountName: 'AZ_VTR_31',
        totalAmount: '100',
        currency: 'USD',
        fulfillmentProvider: 'Mango US',
        syncSource: 'CRON',
        items: [{ productName: 'T-Shirt', quantity: 1 }],
      });
      expect(repo.findNotificationContext).toHaveBeenCalledWith(ORG_ID, ACCOUNT_ID, SHOP_ID);
      expect(outbox.kick).toHaveBeenCalledTimes(1);
    });

    it('payload KHÔNG chứa dữ liệu người mua (email / địa chỉ / SĐT)', async () => {
      const order = buildOrder('A', 100, {
        buyer_email: 'buyer@example.com',
        recipient_address: { phone_number: '(+1)555', full_address: '1 Main St' },
      });

      await service.ingestBatch([order], CTX);

      const payload = JSON.stringify(calls()[0][1]);
      expect(payload).not.toMatch(/buyer@example\.com|555|Main St/);
    });

    it('TEST 2/3 — đơn đã tồn tại (kể cả đổi trạng thái) ⇒ KHÔNG ghi sự kiện', async () => {
      const order = buildOrder('A', 200, { status: 'DELIVERED' });
      repo.findSnapshotsByTiktokOrderIds.mockResolvedValue(
        snapshotOf(order, { tiktokUpdateTime: 100n }),
      );

      const result = await service.ingestBatch([order], CTX);

      expect(result.updated).toBe(1);
      expect(outbox.enqueueInTransaction).not.toHaveBeenCalled();
      expect(outbox.kick).not.toHaveBeenCalled();
    });

    it('lô 10 đơn: 7 đã có + 3 mới ⇒ đúng 3 sự kiện (không phải 10)', async () => {
      const orders = Array.from({ length: 10 }, (_, i) => buildOrder(`O${i}`, 100));
      const existing = new Map();
      for (const order of orders.slice(0, 7)) {
        existing.set(order.id, snapshotOf(order).get(order.id));
      }
      repo.findSnapshotsByTiktokOrderIds.mockResolvedValue(existing);

      const result = await service.ingestBatch(orders, CTX);

      expect(result.created).toBe(3);
      expect(calls().map((call) => call[1][0].payload.tiktokOrderId)).toEqual(['O7', 'O8', 'O9']);
    });

    it('TEST 4 — đồng bộ THỦ CÔNG ⇒ vẫn thông báo (nguồn MANUAL)', async () => {
      await service.ingestBatch([buildOrder('A', 100)], { ...CTX, source: 'MANUAL' });
      expect(calls()[0][1][0].payload.syncSource).toBe('MANUAL');
    });

    it('TEST 5 — đồng bộ theo lịch (CRON) ⇒ thông báo', async () => {
      await service.ingestBatch([buildOrder('A', 100)], CTX);
      expect(calls()).toHaveLength(1);
    });

    it('pha BACKFILL (kéo lịch sử) ⇒ KHÔNG thông báo, không đọc cấu hình', async () => {
      await service.ingestBatch([buildOrder('A', 100)], { ...CTX, source: 'BACKFILL' });
      expect(outbox.isEnabled).not.toHaveBeenCalled();
      expect(outbox.enqueueInTransaction).not.toHaveBeenCalled();
    });

    it('TEST 17 — tổ chức tắt Telegram ⇒ không ghi sự kiện, đơn vẫn được tạo', async () => {
      outbox.isEnabled.mockResolvedValue(false);
      const result = await service.ingestBatch([buildOrder('A', 100)], CTX);
      expect(result.created).toBe(1);
      expect(outbox.enqueueInTransaction).not.toHaveBeenCalled();
    });

    it('TEST 6/16 — hai tiến trình cùng tạo một đơn: bên thua rollback (P2002) ⇒ không có sự kiện thứ hai', async () => {
      const order = buildOrder('A', 100);
      repo.findSnapshotsByTiktokOrderIds
        .mockResolvedValueOnce(new Map())
        .mockResolvedValueOnce(snapshotOf(order));
      repo.createOrder.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: '6.0.0',
        }),
      );

      const result = await service.ingestBatch([order], CTX);

      expect(result.updated).toBe(1);
      expect(outbox.enqueueInTransaction).not.toHaveBeenCalled();
      expect(outbox.kick).not.toHaveBeenCalled();
    });

    it('TEST 18/19 — lỗi khi đọc cấu hình thông báo ⇒ đồng bộ đơn vẫn thành công', async () => {
      outbox.isEnabled.mockRejectedValue(new Error('db timeout'));
      const result = await service.ingestBatch([buildOrder('A', 100)], CTX);
      expect(result.created).toBe(1);
      expect(result.failed).toBe(0);
      expect(outbox.enqueueInTransaction).not.toHaveBeenCalled();
    });

    it('scheduler / retry chạy lại cùng đơn ⇒ lần 2 là SKIP, không ghi sự kiện', async () => {
      const order = buildOrder('A', 100);
      await service.ingestBatch([order], CTX);
      repo.findSnapshotsByTiktokOrderIds.mockResolvedValue(snapshotOf(order));
      outbox.enqueueInTransaction.mockClear();

      await service.ingestBatch([order], CTX);

      expect(outbox.enqueueInTransaction).not.toHaveBeenCalled();
    });
  });
  /**
   * Đơn bị HUỶ trên TikTok (vd 577707186642260561 — "Canceled · Canceled by Seller") phải được kéo
   * về đúng trạng thái. TikTok trả `status = CANCELLED` + `cancellation_initiator = SELLER|BUYER|SYSTEM`;
   * hệ thống lưu NGUYÊN mã trạng thái (không có bảng ánh xạ riêng) và người huỷ vào
   * `cancellation_initiator`.
   */
  describe('Huỷ đơn trên TikTok', () => {
    const before = () =>
      buildOrder('577707186642260561', 1000, { status: 'AWAITING_COLLECTION' });
    const cancelled = (initiator: string, updateTime = 2000) =>
      buildOrder('577707186642260561', updateTime, {
        status: 'CANCELLED',
        cancellation_initiator: initiator,
        cancel_reason: 'Seller cancelled',
        cancel_time: updateTime,
      });

    let logSpy: jest.SpyInstance;
    beforeEach(() => {
      logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    });
    afterEach(() => logSpy.mockRestore());

    it('🔴 Case 1/2 — Awaiting Collection → TikTok "Canceled by Seller" ⇒ UPDATE status = CANCELLED, người huỷ = SELLER', async () => {
      repo.findSnapshotsByTiktokOrderIds.mockResolvedValue(snapshotOf(before()));

      const result = await service.ingestBatch([cancelled('SELLER')], CTX);

      expect(result).toEqual(expect.objectContaining({ created: 0, updated: 1, failed: 0 }));
      const patch = callArg<Record<string, unknown>>(repo.updateOrder, 0, 2);
      expect(patch).toEqual(
        expect.objectContaining({
          status: 'CANCELLED',
          cancellationInitiator: 'SELLER',
          cancelReason: 'Seller cancelled',
        }),
      );
      expect(repo.createOrder).not.toHaveBeenCalled();
    });

    it('huỷ bởi người mua ⇒ cùng status CANCELLED, người huỷ = BUYER', async () => {
      repo.findSnapshotsByTiktokOrderIds.mockResolvedValue(snapshotOf(before()));

      await service.ingestBatch([cancelled('BUYER')], CTX);

      expect(callArg<Record<string, unknown>>(repo.updateOrder, 0, 2)).toEqual(
        expect.objectContaining({ status: 'CANCELLED', cancellationInitiator: 'BUYER' }),
      );
    });

    it('ghi log ORDER_SYNC trước → sau (không có dữ liệu người mua)', async () => {
      repo.findSnapshotsByTiktokOrderIds.mockResolvedValue(snapshotOf(before()));

      await service.ingestBatch([cancelled('SELLER')], { ...CTX, source: 'MANUAL' });

      const entry = logSpy.mock.calls
        .map((call: unknown[]) => call[0] as Record<string, unknown>)
        .find((payload) => payload?.operation === 'ORDER_SYNC');
      expect(entry).toEqual(
        expect.objectContaining({
          tiktokOrderId: '577707186642260561',
          statusBefore: 'AWAITING_COLLECTION',
          statusAfter: 'CANCELLED',
          cancellationInitiator: 'SELLER',
          source: 'MANUAL',
        }),
      );
      expect(JSON.stringify(entry)).not.toMatch(/recipient|buyer_email|access/i);
    });

    it('🔴 Case 5 — đồng bộ lại 3 lần ⇒ 1 UPDATE rồi SKIP, không tạo đơn / item trùng', async () => {
      repo.findSnapshotsByTiktokOrderIds.mockResolvedValueOnce(snapshotOf(before()));
      const first = await service.ingestBatch([cancelled('SELLER')], CTX);

      // Sau lần 1 DB đã giữ bản CANCELLED (cùng update_time + hash).
      repo.findSnapshotsByTiktokOrderIds.mockResolvedValue(snapshotOf(cancelled('SELLER')));
      repo.findItemHashesByOrderIds.mockResolvedValue(new Map());
      const second = await service.ingestBatch([cancelled('SELLER')], CTX);
      const third = await service.ingestBatch([cancelled('SELLER')], CTX);

      expect(first.updated).toBe(1);
      expect(second).toEqual(expect.objectContaining({ updated: 0, skipped: 1, created: 0 }));
      expect(third).toEqual(expect.objectContaining({ updated: 0, skipped: 1, created: 0 }));
      expect(repo.createOrder).not.toHaveBeenCalled();
      expect(repo.updateOrder).toHaveBeenCalledTimes(1);
      expect(outbox.enqueueInTransaction).not.toHaveBeenCalled();
    });

    it('🔴 Case 6b — chỉ ghi ĐÚNG đơn TikTok trả về: đơn khác trong lô không bị đổi trạng thái', async () => {
      const other = buildOrder('other-order', 1000, { status: 'AWAITING_SHIPMENT' });
      repo.findSnapshotsByTiktokOrderIds.mockResolvedValue(
        new Map([...snapshotOf(before()), ...snapshotOf(other)]),
      );

      const result = await service.ingestBatch([cancelled('SELLER'), other], CTX);

      expect(result).toEqual(expect.objectContaining({ updated: 1, skipped: 1 }));
      expect(repo.updateOrder).toHaveBeenCalledTimes(1);
      expect(repo.touchLastSynced).toHaveBeenCalledWith(['other-order'], ORG_ID, expect.any(Date));
    });

    it('🔴 Case 6 — chỉ ghi dữ liệu ĐƠN TikTok: không có trường fulfillment / nhà cung cấp / base cost trong bản ghi', async () => {
      repo.findSnapshotsByTiktokOrderIds.mockResolvedValue(snapshotOf(before()));

      await service.ingestBatch([cancelled('SELLER')], CTX);

      const keys = Object.keys(callArg<Record<string, unknown>>(repo.updateOrder, 0, 2));
      // (`fulfillmentType` / `shippingProvider` là trường logistics CỦA TikTok, không phải fulfillment nội bộ.)
      expect(
        keys.filter((key) => /providerOrder|baseCost|fulfillmentStatus|fulfillmentId|fulfillmentAccount/i.test(key)),
      ).toEqual([]);
    });
  });

  describe('Đơn ON_HOLD (577716473747509358)', () => {
    const ID = '577716473747509358';
    // update_time thật của đơn trong DB: 1795835138 (2026-11-28T03:05:38Z).
    const onHold = () => buildOrder(ID, 1795835138, { status: 'ON_HOLD' });

    let logSpy: jest.SpyInstance;
    let warnSpy: jest.SpyInstance;
    beforeEach(() => {
      logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    });
    afterEach(() => {
      logSpy.mockRestore();
      warnSpy.mockRestore();
    });

    const syncLog = (spy: jest.SpyInstance) =>
      spy.mock.calls
        .map((call: unknown[]) => call[0] as Record<string, unknown>)
        .find((payload) => payload?.operation === 'ORDER_SYNC');

    it('🔴 Case 1/4 — TikTok chuyển ON_HOLD → AWAITING_SHIPMENT (sync thủ công) ⇒ UPDATE, KHÔNG có luật giữ ON_HOLD', async () => {
      repo.findSnapshotsByTiktokOrderIds.mockResolvedValue(snapshotOf(onHold()));

      const result = await service.ingestBatch(
        [buildOrder(ID, 1795836000, { status: 'AWAITING_SHIPMENT' })],
        { ...CTX, source: 'MANUAL' },
      );

      expect(result.updated).toBe(1);
      expect(callArg<Record<string, unknown>>(repo.updateOrder, 0, 1)).toBe('existing-uuid');
      expect(callArg<Record<string, unknown>>(repo.updateOrder, 0, 2)).toEqual(
        expect.objectContaining({ status: 'AWAITING_SHIPMENT', syncSource: 'MANUAL' }),
      );
    });

    it('🔴 Case 2 — ON_HOLD → CANCELLED (buyer huỷ trong thời gian chờ) ⇒ UPDATE', async () => {
      repo.findSnapshotsByTiktokOrderIds.mockResolvedValue(snapshotOf(onHold()));

      await service.ingestBatch(
        [buildOrder(ID, 1795836000, { status: 'CANCELLED', cancellation_initiator: 'BUYER' })],
        CTX,
      );

      expect(callArg<Record<string, unknown>>(repo.updateOrder, 0, 2)).toEqual(
        expect.objectContaining({ status: 'CANCELLED', cancellationInitiator: 'BUYER' }),
      );
    });

    it('🔴 Case 7 — TikTok VẪN trả ON_HOLD, cùng update_time ⇒ SKIP và log rõ lý do (đúng dấu vết DB: sync_version 0, last_synced_at vẫn tăng)', async () => {
      repo.findSnapshotsByTiktokOrderIds.mockResolvedValue(snapshotOf(onHold()));

      const result = await service.ingestBatch([onHold()], { ...CTX, source: 'MANUAL' });

      expect(result).toEqual(expect.objectContaining({ updated: 0, skipped: 1 }));
      expect(repo.updateOrder).not.toHaveBeenCalled();
      expect(repo.touchLastSynced).toHaveBeenCalledWith([ID], ORG_ID, expect.any(Date));
      expect(syncLog(logSpy)).toEqual(
        expect.objectContaining({
          tiktokOrderId: ID,
          tiktokStatus: 'ON_HOLD',
          storedStatus: 'ON_HOLD',
          result: 'SKIPPED_UNCHANGED',
        }),
      );
    });

    it('🔴 Case 5 — bản chụp CŨ HƠN (ON_HOLD) đến sau bản mới (AWAITING_SHIPMENT) ⇒ KHÔNG ghi đè ngược', async () => {
      const newer = buildOrder(ID, 1795836000, { status: 'AWAITING_SHIPMENT' });
      repo.findSnapshotsByTiktokOrderIds.mockResolvedValue(snapshotOf(newer));

      // Hash khác (status khác) nhưng update_time cũ hơn — trước đây nhánh hash vẫn UPDATE.
      const result = await service.ingestBatch([onHold()], CTX);

      expect(result).toEqual(expect.objectContaining({ updated: 0, skipped: 1 }));
      expect(repo.updateOrder).not.toHaveBeenCalled();
      expect(syncLog(warnSpy)).toEqual(
        expect.objectContaining({
          tiktokStatus: 'ON_HOLD',
          storedStatus: 'AWAITING_SHIPMENT',
          result: 'SKIPPED_STALE',
        }),
      );
    });

    it('Case 5 — race INSERT: bên thắng đã ghi bản mới hơn ⇒ bên thua không ghi đè ngược', async () => {
      const newer = buildOrder(ID, 1795836000, { status: 'AWAITING_SHIPMENT' });
      repo.findSnapshotsByTiktokOrderIds
        .mockResolvedValueOnce(new Map())
        .mockResolvedValueOnce(snapshotOf(newer));
      repo.createOrder.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'x' }),
      );

      await service.ingestBatch([onHold()], CTX);

      expect(repo.updateOrder).not.toHaveBeenCalled();
    });

    it('force = true (ghi đè tường minh của admin) vẫn ghi kể cả bản cũ hơn — giữ hành vi API đã công bố', async () => {
      const newer = buildOrder(ID, 1795836000, { status: 'AWAITING_SHIPMENT' });
      repo.findSnapshotsByTiktokOrderIds.mockResolvedValue(snapshotOf(newer));

      const result = await service.ingestBatch([onHold()], { ...CTX, force: true });

      expect(result.updated).toBe(1);
    });
  });
});
