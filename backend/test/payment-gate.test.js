import { test, afterEach, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import Order from "../src/models/order.model.js";
import Payment from "../src/models/payment.model.js";
import Notification from "../src/models/notification.model.js";
import { transitionPickup } from "../src/services/orderPickup.service.js";

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "local-unit-tests-only";

afterEach(() => mock.restoreAll());
beforeEach(() => {
  mock.method(Notification, "findOne", async () => null);
});

const id = () => new mongoose.Types.ObjectId().toString();
const branchId = id();
const customerId = id();
const orderId = id();

const customer = { id: customerId, role: "customer" };
const frontDesk = { id: id(), role: "front_desk", branch_id: branchId };
const manager = { id: id(), role: "branch_manager", branch_id: branchId };
const now = new Date("2026-12-19T12:00:00Z");

const makeOrder = (overrides = {}) => ({
  _id: orderId,
  customer_id: customerId,
  branch_id: branchId,
  status: "ready",
  payment_status: "unpaid",
  total_price: 5000,
  express_surcharge: 0,
  amount_due: 5000,
  received_at: new Date("2026-12-17T12:00:00Z"),
  ...overrides,
});

function chain(value) {
  const query = {
    then(resolve, reject) {
      return Promise.resolve(value).then(resolve, reject);
    },
  };
  for (const method of ["select", "sort", "skip", "limit", "populate", "lean", "session"]) {
    query[method] = () => query;
  }
  return query;
}

function setupMocks(order, { netPaid = 0, updateReturns = undefined } = {}) {
  const session = {
    withTransaction: async (fn) => fn(),
    endSession: mock.fn(async () => {}),
  };
  mock.method(mongoose, "startSession", async () => session);
  mock.method(Order, "findById", () => chain(order));
  mock.method(Payment, "aggregate", () => chain([{ _id: null, netPaid }]));
  const update = mock.method(
    Order,
    "findOneAndUpdate",
    async (_filter, change) =>
      updateReturns === null ? null : { ...order, ...change.$set },
  );
  const notice = mock.method(Notification, "create", async (docs) => docs);
  return { session, update, notice };
}

test("unpaid order blocks staff send and confirm with clear 409 balance message", async () => {
  for (const [actor, action] of [
    [frontDesk, "send"],
    [manager, "send"],
    [frontDesk, "confirm"],
    [manager, "confirm"],
  ]) {
    const { update, notice } = setupMocks(makeOrder({ payment_status: "unpaid" }));
    await assert.rejects(
      transitionPickup({ orderId, actor, action, now }),
      (err) => err.statusCode === 409 && err.message === "Payment of ₦5,000 is outstanding",
    );
    assert.equal(update.mock.callCount(), 0);
    assert.equal(notice.mock.callCount(), 0);
  }
});

test("unpaid order blocks customer confirm with a plain 409 message without internal details", async () => {
  const { update, notice } = setupMocks(makeOrder({ payment_status: "unpaid", amount_due: 5000 }));
  await assert.rejects(
    transitionPickup({ orderId, actor: customer, action: "confirm", now }),
    (err) =>
      err.statusCode === 409 &&
      !err.message.includes("₦") &&
      !/outstanding/i.test(err.message),
  );
  assert.equal(update.mock.callCount(), 0);
  assert.equal(notice.mock.callCount(), 0);
});

test("part payment blocks staff handover and reports only remaining balance", async () => {
  const { update, notice } = setupMocks(
    makeOrder({ payment_status: "part_payment", amount_due: 5000 }),
    { netPaid: 2000 },
  );
  await assert.rejects(
    transitionPickup({ orderId, actor: frontDesk, action: "send", now }),
    (err) => err.statusCode === 409 && err.message === "Payment of ₦3,000 is outstanding",
  );
  assert.equal(update.mock.callCount(), 0);
  assert.equal(notice.mock.callCount(), 0);
});

test("part payment blocks customer confirm with a plain 409 message", async () => {
  const { update } = setupMocks(
    makeOrder({ payment_status: "part_payment", amount_due: 5000 }),
    { netPaid: 2000 },
  );
  await assert.rejects(
    transitionPickup({ orderId, actor: customer, action: "confirm", now }),
    (err) => err.statusCode === 409 && !err.message.includes("₦"),
  );
  assert.equal(update.mock.callCount(), 0);
});

test("paid order allows send and confirm and enforces payment_status in atomic filter", async () => {
  for (const [actor, action, expectedStatus] of [
    [frontDesk, "send", "sent_out"],
    [manager, "confirm", "delivered"],
    [customer, "confirm", "delivered"],
  ]) {
    const { update, notice } = setupMocks(makeOrder({ payment_status: "paid" }));
    const res = await transitionPickup({ orderId, actor, action, now });
    assert.equal(res.status, expectedStatus);
    assert.equal(update.mock.callCount(), 1);
    assert.equal(update.mock.calls[0].arguments[0].payment_status, "paid");
    assert.equal(notice.mock.callCount(), 1);
  }
});

test("refunded order is blocked from send and confirm", async () => {
  for (const [actor, action] of [
    [manager, "send"],
    [frontDesk, "confirm"],
  ]) {
    const { update, notice } = setupMocks(makeOrder({ payment_status: "refunded" }));
    await assert.rejects(
      transitionPickup({ orderId, actor, action, now }),
      (err) => err.statusCode === 409 && err.message === "Payment of ₦5,000 is outstanding",
    );
    assert.equal(update.mock.callCount(), 0);
    assert.equal(notice.mock.callCount(), 0);
  }
});

test("concurrent refund race fails atomically in findOneAndUpdate without sending notice", async () => {
  const { update, notice } = setupMocks(makeOrder({ payment_status: "paid" }), {
    updateReturns: null,
  });
  await assert.rejects(
    transitionPickup({ orderId, actor: frontDesk, action: "send", now }),
    (err) => err.statusCode === 409,
  );
  assert.equal(update.mock.callCount(), 1);
  assert.equal(update.mock.calls[0].arguments[0].payment_status, "paid");
  assert.equal(notice.mock.callCount(), 0);
});

test("automatic pickup remains unaffected by payment status", async () => {
  const { update, notice } = setupMocks(
    makeOrder({
      status: "sent_out",
      payment_status: "unpaid",
      auto_pickup_at: now,
    }),
  );
  const res = await transitionPickup({ orderId, action: "automatic", now });
  assert.equal(res.status, "delivered");
  assert.equal(res.pickup_confirmation_source, "automatic");
  assert.equal(update.mock.calls[0].arguments[0].payment_status, undefined);
  assert.equal(notice.mock.callCount(), 1);
});
