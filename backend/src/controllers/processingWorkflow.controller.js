import Employee from "../models/employee.model.js";
import LeaveRequest from "../models/leaveRequest.model.js";
import Order from "../models/order.model.js";
import Product from "../models/product.model.js";
import StockMovement from "../models/stockMovement.model.js";
import logger from "../utils/logger.js";
import ProcessingWorkflow from "../models/processingWorkflow.model.js";
import createNotification from "../services/notification.service.js";
import ApiError from "../utils/apiError.js";
import apiResponse from "../utils/apiResponse.js";
import asyncHandler from "../utils/asyncHandler.js";
import { STAGE_SERVICE_CATEGORIES } from "../config/serviceSupplies.config.js";
import {
  consumeReservedSuppliesForStep,
  releaseReservedSuppliesForOrder,
} from "../services/inventoryConsumption.service.js";
import { getBranchAttendantsAvailability } from "../services/workflowAssignment.service.js";

// Maximum active orders an attendant can have at a time
const MAX_ACTIVE_ORDERS_PER_EMPLOYEE = 5;
const NON_ACTIVE_ORDER_STATUSES = [
  "ready",
  "sent_out",
  "delivered",
  "cancelled",
];

// Count active orders for an employee
async function countActiveOrdersForEmployee(employeeId) {
  const orderIds = await ProcessingWorkflow.find({
    "steps.employee_id": employeeId,
  }).distinct("order_id");
  if (orderIds.length === 0) return 0;
  return Order.countDocuments({
    _id: { $in: orderIds },
    status: { $nin: NON_ACTIVE_ORDER_STATUSES },
  });
}

const workflowPopulate = [
  {
    path: "order_id",
    populate: [
      { path: "customer_id", select: "name" },
      { path: "branch_id", select: "name" },
    ],
  },
  { path: "branch_id", select: "name" },
  {
    path: "steps.employee_id",
    populate: { path: "user_id", select: "name email" },
  },
];

async function manageBranchWorkflow(user, branchId) {
  if (!["admin", "branch_manager"].includes(user.role)) {
    throw new ApiError(
      403,
      "Only admins and branch managers can manage processing workflows",
    );
  }
  if (
    user.role === "branch_manager" &&
    user.branch_id !== branchId.toString()
  ) {
    throw new ApiError(403, "You can only manage workflows for your branch");
  }
}

async function checkCanReviewQuality(user, branchId) {
  if (!["admin", "branch_manager", "front_desk"].includes(user.role)) {
    throw new ApiError(
      403,
      "Only front desk, branch managers and admins can review quality",
    );
  }
  if (
    ["branch_manager", "front_desk"].includes(user.role) &&
    user.branch_id &&
    user.branch_id.toString() !== branchId.toString()
  ) {
    throw new ApiError(403, "You can only review quality for your branch");
  }
}

export const createWorkflow = asyncHandler(async (req, res) => {
  const { order_id, steps } = req.body;
  const order = await Order.findById(order_id);

  if (!order) throw new ApiError(404, "Order not found");

  await manageBranchWorkflow(req.user, order.branch_id);
  if (!["received", "processing"].includes(order.status)) {
    throw new ApiError(
      409,
      "The order must be received before processing can begin",
    );
  }
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new ApiError(400, "Add at least one workflow process");
  }
  const active = await ProcessingWorkflow.exists({
    order_id,
    status: "active",
  });
  if (active)
    throw new ApiError(
      409,
      "This order already has an active processing workflow",
    );

  const employees = await Employee.find({
    _id: { $in: steps.map((step) => step.employee_id) },
    branch_id: order.branch_id,
    is_active: true,
  }).populate("user_id", "name");
  if (
    employees.length !== new Set(steps.map((step) => step.employee_id)).size
  ) {
    throw new ApiError(
      400,
      "Every process must use an active employee from the order branch",
    );
  }

  // order categories . This avoids empty supply requests made by manager.
  const orderCategories = new Set(
    order.items.map((item) => item.category).filter(Boolean),
  );
  for (const step of steps) {
    const relevantCategories = STAGE_SERVICE_CATEGORIES[step.name];
    if (
      relevantCategories &&
      !relevantCategories.some((category) => orderCategories.has(category))
    ) {
      throw new ApiError(
        400,
        `The "${step.name}" stage doesn't match any service on this order (order has: ${[...orderCategories].join(", ") || "no categorized services"}). Choose a stage that matches what was actually ordered.`,
      );
    }
  }

  // Workload cap: don't pile more active orders onto an already-loaded attendant
  const uniqueEmployeeIds = [...new Set(steps.map((step) => step.employee_id))];
  for (const employeeId of uniqueEmployeeIds) {
    const activeCount = await countActiveOrdersForEmployee(employeeId);
    if (activeCount >= MAX_ACTIVE_ORDERS_PER_EMPLOYEE) {
      const employee = employees.find(
        (item) => item._id.toString() === employeeId,
      );
      throw new ApiError(
        409,
        `${employee?.user_id?.name ?? "This employee"} already has ${activeCount} active orders (max ${MAX_ACTIVE_ORDERS_PER_EMPLOYEE}) and cannot be assigned more until some are marked ready`,
      );
    }
  }

  // Filter out employees with approved leave overlapping now -> order's expected delivery time
  const windowStart = new Date();
  const windowEnd = order.delivery_time
    ? new Date(order.delivery_time)
    : new Date(
        Date.now() +
          (order.fulfillment?.turnaround_hours || 24) * 60 * 60 * 1000,
      );

  const overlappingLeave = await LeaveRequest.findOne({
    employee_id: { $in: uniqueEmployeeIds },
    status: "approved",
    start_date: { $lte: windowEnd },
    end_date: { $gte: windowStart },
  });
  if (overlappingLeave) {
    const employee = employees.find(
      (item) => item._id.toString() === overlappingLeave.employee_id.toString(),
    );
    throw new ApiError(
      400,
      `${employee?.user_id?.name ?? "Assigned employee"} has approved leave during this order's processing window`,
    );
  }

  // Check if there is an active workflow for order to avoid redundant workflows
  const previous = await ProcessingWorkflow.findOne({ order_id }).sort({
    cycle: -1,
  });
  const workflow = await ProcessingWorkflow.create({
    order_id,
    branch_id: order.branch_id,
    cycle: (previous?.cycle ?? 0) + 1,
    created_by: req.user.id,
    steps: steps.map((step, index) => ({
      name: step.name,
      employee_id: step.employee_id,
      sequence: index + 1,
    })),
  });
  order.status = "processing";
  await order.save();

  const employeeById = new Map(
    employees.map((employee) => [employee._id.toString(), employee]),
  );
  const reference = `ORD-${order._id.toString().slice(-6).toUpperCase()}`;
  await Promise.all(
    workflow.steps.map((step) => {
      const employee = employeeById.get(step.employee_id.toString());

      // Create notification for each step
      return createNotification({
        user_id: employee.user_id._id,
        order_id: order._id,
        type: "task_assigned",
        message: `You were assigned “${step.name}” for ${reference}.`,
      });
    }),
  );
  await workflow.populate(workflowPopulate);
  return apiResponse(res, 201, workflow, "Processing workflow created");
});

export const getWorkflows = asyncHandler(async (req, res) => {
  // Customer cannot access internal processing workflows
  if (req.user.role === "customer") {
    throw new ApiError(
      403,
      "Customers cannot access internal processing workflows",
    );
  }

  // Create a query object
  const query = {};

  // Employee can only view their own workflows
  if (req.user.role === "employee") {
    const employee = await Employee.findOne({ user_id: req.user.id });
    if (!employee) throw new ApiError(404, "Employee record not found");
    query["steps.employee_id"] = employee._id;
  } else if (req.user.role !== "admin") {
    if (!req.user.branch_id)
      throw new ApiError(403, "You are not assigned to a branch");
    query.branch_id = req.user.branch_id;
  } else if (req.query.branch_id) {
    query.branch_id = req.query.branch_id;
  }

  // Get workflows and populate them
  const workflows = await ProcessingWorkflow.find(query)
    .populate(workflowPopulate)
    .sort({ createdAt: -1 });
  return apiResponse(res, 200, workflows, "Processing workflows fetched");
});

// Get workflows for a specific order
export const getOrderWorkflows = asyncHandler(async (req, res) => {
  // Customer cannot access internal processing workflows
  if (req.user.role === "customer") {
    throw new ApiError(
      403,
      "Customers cannot access internal processing workflows",
    );
  }

  // Get the order
  const order = await Order.findById(req.params.orderId);
  if (!order) throw new ApiError(404, "Order not found");

  if (
    req.user.role !== "admin" &&
    req.user.branch_id !== order.branch_id.toString()
  ) {
    throw new ApiError(403, "You can only view workflows for your branch");
  }

  // Employee must be assigned to the order to view it
  if (req.user.role === "employee") {
    const employee = await Employee.findOne({ user_id: req.user.id });
    const assigned = employee
      ? await ProcessingWorkflow.exists({
          order_id: order._id,
          "steps.employee_id": employee._id,
        })
      : false;
    if (!assigned)
      throw new ApiError(403, "You are not assigned to this order");
  }

  // Get workflows and populate them
  const workflows = await ProcessingWorkflow.find({ order_id: order._id })
    .populate(workflowPopulate)
    .sort({ cycle: -1 });
  return apiResponse(res, 200, workflows, "Order workflows fetched");
});

// Update step status
export const updateStep = asyncHandler(async (req, res) => {
  // Get the workflow
  const workflow = await ProcessingWorkflow.findById(req.params.id);
  if (!workflow) throw new ApiError(404, "Workflow not found");

  // Check if workflow is active
  if (workflow.status !== "active")
    throw new ApiError(409, "This workflow is no longer active");

  // Get the step
  const step = workflow.steps.id(req.params.stepId);
  if (!step) throw new ApiError(404, "Workflow process not found");

  // Employee must be assigned to the step
  const employee = await Employee.findOne({ user_id: req.user.id });
  if (!employee || step.employee_id.toString() !== employee._id.toString()) {
    throw new ApiError(
      403,
      "Only the assigned employee can update this process",
    );
  }

  // Check if the previous process is completed
  const previousIncomplete = workflow.steps.some(
    (item) => item.sequence < step.sequence && item.status !== "completed",
  );
  if (previousIncomplete)
    throw new ApiError(409, "The previous process must be completed first");

  // Handle accept action
  if (req.body.action === "accept" && step.status === "assigned") {
    const order = await Order.findById(workflow.order_id);
    if (!order) throw new ApiError(404, "Order not found");

    const prevStepStatus = step.status;
    const prevOrderProcessingStarted = order.processing_started_at;
    const prevOrderStatus = order.status;
    const initialSuppliesReserved = (order.supplies_reserved || []).map((s) => ({
      ...(s.toObject ? s.toObject() : s),
    }));
    const initialSuppliesUsedCount = (order.supplies_used || []).length;

    // Convert this stage's reserved supplies into actual stock usage
    const consumedResult = await consumeReservedSuppliesForStep({
      order,
      step,
      employee_id: employee._id,
    });

    step.status = "accepted";
    step.accepted_at = new Date();

    order.status = "processing";
    order.is_stalled = false;
    order.stalled_reason = null;
    const needsStartedAt = !order.processing_started_at;
    if (needsStartedAt) {
      order.processing_started_at = new Date();
    }

    try {
      await order.save();
      await workflow.save();
    } catch (saveErr) {
      step.status = prevStepStatus;
      delete step.accepted_at;
      order.status = prevOrderStatus;
      order.processing_started_at = prevOrderProcessingStarted;
      order.supplies_reserved = initialSuppliesReserved;
      if (order.supplies_used) {
        order.supplies_used.splice(initialSuppliesUsedCount);
      }
      await order.save().catch(() => {});

      if (consumedResult?.appliedProducts?.length) {
        await Promise.all(
          consumedResult.appliedProducts.map((p) =>
            Product.updateOne(
              { _id: p.productId },
              { $inc: { quantity: p.quantity, reserved_quantity: p.quantity } },
            ).catch(() => {}),
          ),
        );
      }
      if (consumedResult?.createdMovements?.length) {
        await StockMovement.deleteMany({
          _id: { $in: consumedResult.createdMovements },
        }).catch(() => {});
      }
      throw saveErr;
    }

    if (needsStartedAt) {
      const reference = `ORD-${order._id.toString().slice(-6).toUpperCase()}`;
      try {
        await createNotification({
          user_id: order.customer_id,
          order_id: order._id,
          type: "processing",
          message: `Your order ${reference} has started processing.`,
        });
      } catch (notifErr) {
        logger.error("Failed to notify customer of processing start:", {
          error: notifErr.message,
        });
      }
    }

    await workflow.populate(workflowPopulate);
    return apiResponse(res, 200, workflow, "Workflow process updated");
  } else if (req.body.action === "complete" && step.status === "accepted") {
    step.status = "completed";
    step.completed_at = new Date();
  } else {
    throw new ApiError(
      409,
      "That action is not valid for the current process status",
    );
  }

  // if all steps are completed, update the workflow status and notify the branch manager
  if (workflow.steps.every((item) => item.status === "completed")) {
    workflow.status = "completed";
    const order = await Order.findById(workflow.order_id);
    order.status = "quality_check";
    await order.save();

    const managers = await Employee.find({
      branch_id: order.branch_id,
      is_active: true,
    }).populate({
      path: "user_id",
      match: { role: "branch_manager", is_active: true },
      select: "_id",
    });

    // Create notification for branch manager
    const reference = `ORD-${order._id.toString().slice(-6).toUpperCase()}`;

    await Promise.all(
      managers
        .filter((manager) => manager.user_id)
        .map((manager) =>
          createNotification({
            user_id: manager.user_id._id,
            order_id: order._id,
            type: "inspecting",
            message: `${reference} has completed processing and is ready for quality check.`,
          }),
        ),
    );
  }
  await workflow.save();
  await workflow.populate(workflowPopulate);
  return apiResponse(res, 200, workflow, "Workflow process updated");
});

// review quality
export const reviewQuality = asyncHandler(async (req, res) => {
  const workflow = await ProcessingWorkflow.findById(req.params.id);
  if (!workflow) throw new ApiError(404, "Workflow not found");
  await checkCanReviewQuality(req.user, workflow.branch_id);
  if (workflow.status !== "completed")
    throw new ApiError(409, "Processing is not complete");
  const order = await Order.findById(workflow.order_id);
  if (order.status !== "quality_check")
    throw new ApiError(409, "Order is not awaiting quality check");

  const reference = `ORD-${order._id.toString().slice(-6).toUpperCase()}`;

  // handle pass or fail
  order.is_stalled = false;
  order.stalled_reason = null;
  if (req.body.result === "pass") {
    order.status = "ready";
    order.ready_at = new Date();
    workflow.status = "completed";
    workflow.qc_notes = null;
    await workflow.save();
    await order.save();

    await createNotification({
      user_id: order.customer_id,
      order_id: order._id,
      type: "order_ready",
      message:
        order.payment_status === "paid"
          ? `Your order ${reference} is ready for collection/delivery.`
          : `Your order ${reference} is ready. Pay online or at the branch.`,
    });

    await workflow.populate(workflowPopulate);
    return apiResponse(res, 200, workflow, "Quality check passed");
  } else if (req.body.result === "fail") {
    workflow.status = "qc_failed";
    workflow.qc_notes = req.body.notes || "Quality check failed. Needs reprocessing.";
    await workflow.save();

    // Re-route to same attendant for reprocessing in a single step
    const lastStep = workflow.steps[workflow.steps.length - 1];
    const sameAttendantId = lastStep?.employee_id;

    const previous = await ProcessingWorkflow.findOne({ order_id: order._id }).sort({
      cycle: -1,
    });

    const nextWorkflow = await ProcessingWorkflow.create({
      order_id: order._id,
      branch_id: order.branch_id,
      cycle: (previous?.cycle ?? 0) + 1,
      created_by: req.user.id,
      qc_notes: req.body.notes || null,
      steps: [
        {
          name: "processing",
          sequence: 1,
          employee_id: sameAttendantId,
          status: "assigned",
        },
      ],
    });

    order.status = "processing";
    await order.save();

    const attendant = await Employee.findById(sameAttendantId).populate("user_id");
    if (attendant?.user_id) {
      await createNotification({
        user_id: attendant.user_id._id,
        order_id: order._id,
        type: "task_assigned",
        message: `Order ${reference} failed quality check and was returned to you for reprocessing: "${req.body.notes || "Reprocessing required"}".`,
      });
    }

    await nextWorkflow.populate(workflowPopulate);
    return apiResponse(
      res,
      200,
      nextWorkflow,
      "Quality check failed, returned for reprocessing",
    );
  } else {
    throw new ApiError(400, "Quality result must be pass or fail");
  }
});

// Reassign workflow step to another attendant
export const reassignWorkflow = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { employee_id: targetEmployeeId } = req.body;

  if (!targetEmployeeId) {
    throw new ApiError(400, "employee_id is required for reassignment");
  }

  const workflow = await ProcessingWorkflow.findById(id);
  if (!workflow) throw new ApiError(404, "Workflow not found");

  await manageBranchWorkflow(req.user, workflow.branch_id);

  if (workflow.status !== "active") {
    throw new ApiError(409, "Only active workflows can be reassigned");
  }

  const order = await Order.findById(workflow.order_id);
  if (!order) throw new ApiError(404, "Order not found");

  if (["ready", "sent_out", "delivered", "cancelled"].includes(order.status)) {
    throw new ApiError(409, "Cannot reassign completed, ready, or cancelled orders");
  }

  const targetEmployee = await Employee.findById(targetEmployeeId).populate({
    path: "user_id",
    select: "_id name email role is_active",
  });

  if (
    !targetEmployee ||
    !targetEmployee.is_active ||
    targetEmployee.branch_id.toString() !== workflow.branch_id.toString() ||
    !targetEmployee.user_id ||
    !targetEmployee.user_id.is_active ||
    targetEmployee.user_id.role !== "employee"
  ) {
    throw new ApiError(
      400,
      "Target employee must be an active attendant at this branch",
    );
  }

  const activeCount = await countActiveOrdersForEmployee(targetEmployee._id);
  if (activeCount >= MAX_ACTIVE_ORDERS_PER_EMPLOYEE) {
    throw new ApiError(
      409,
      `${targetEmployee.user_id.name} already has ${activeCount} active orders (max ${MAX_ACTIVE_ORDERS_PER_EMPLOYEE}) and cannot be assigned more until some are marked ready`,
    );
  }

  const windowStart = order.received_at || new Date();
  const windowEnd = order.delivery_time
    ? new Date(order.delivery_time)
    : new Date(
        Date.now() +
          (order.fulfillment?.turnaround_hours || 24) * 60 * 60 * 1000,
      );

  const overlappingLeave = await LeaveRequest.findOne({
    employee_id: targetEmployee._id,
    status: "approved",
    start_date: { $lte: windowEnd },
    end_date: { $gte: windowStart },
  });

  if (overlappingLeave) {
    throw new ApiError(
      400,
      `${targetEmployee.user_id.name} has approved leave during this order's processing window`,
    );
  }

  const activeStep =
    workflow.steps.find((s) => s.status !== "completed") ||
    workflow.steps[workflow.steps.length - 1];

  if (!activeStep) {
    throw new ApiError(409, "No active step found to reassign");
  }

  activeStep.employee_id = targetEmployee._id;
  activeStep.status = "assigned";
  activeStep.assigned_at = new Date();
  activeStep.accepted_at = null;
  workflow.qc_notes = null;

  if (order.status === "processing") {
    order.status = "received";
  }
  order.is_stalled = false;
  order.stalled_reason = null;
  await order.save();

  await workflow.save();

  const reference = `ORD-${order._id.toString().slice(-6).toUpperCase()}`;
  await createNotification({
    user_id: targetEmployee.user_id._id,
    order_id: order._id,
    type: "task_assigned",
    message: `You were assigned “${activeStep.name}” for ${reference} via reassignment.`,
  });

  await workflow.populate(workflowPopulate);
  return apiResponse(res, 200, workflow, "Workflow reassigned successfully");
});

// Get available attendants for branch / order
export const getAttendantsAvailability = asyncHandler(async (req, res) => {
  const { branchId } = req.params;
  const { orderId } = req.query;

  let order = null;
  if (orderId) {
    order = await Order.findById(orderId);
  }

  const bId = branchId || order?.branch_id || req.user.branch_id;
  if (!bId) throw new ApiError(400, "branch_id is required");

  if (
    req.user.role === "branch_manager" &&
    req.user.branch_id &&
    req.user.branch_id !== bId.toString()
  ) {
    throw new ApiError(403, "You can only view attendants for your branch");
  }

  const attendants = await getBranchAttendantsAvailability({
    branch_id: bId,
    order,
  });

  return apiResponse(res, 200, attendants, "Attendants availability fetched");
});
