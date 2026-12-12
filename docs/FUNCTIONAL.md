# Aditya Supply Management — Functional Guide

## 1. Purpose

Aditya Supply Management supports a basic receiving process from purchase order creation through supplier dispatch and gate inspection. The application has three roles: admin, supplier, and gate security.

## 2. Roles and capabilities

| Role | Main responsibilities | Available screens |
|---|---|---|
| Admin | Create supplier and gate accounts; create and assign purchase orders; monitor orders and batches. | Overview, Purchase orders, User management |
| Supplier | View assigned open POs; plan batches; view barcode and batch status; dispatch prepared batches. | Overview, Open orders, My batches |
| Gate security | View deliveries awaiting inspection; look up a barcode; approve or reject a dispatched batch. | Overview, Gate inspection |

Admin creates supplier and gate accounts with an email and initial password. The MVP has no self-registration or password-reset flow. The initial administrator is configured during environment setup.

## 3. Core lifecycle

```text
Admin creates supplier account
        ↓
Supplier profile syncs to supply service
        ↓
Admin creates PO and assigns supplier
        ↓
Supplier creates batch against PO
        ↓
Batch receives a unique barcode and is prepared
        ↓
Supplier dispatches batch
        ↓
Gate looks up barcode and inspects delivery
       ↙                                  ↘
Approve                                  Reject + reason
   ↓                                          ↓
Add quantity to PO                     No received quantity added
   ↓                                          ↓
PO complete at target                  Rejected quantity can be replanned
```

## 4. Functional workflows

### 4.1 Administrator setup

1. Sign in with the initial admin account.
2. Open **User management**.
3. Create one or more supplier accounts and gate-security accounts.
4. Give each user their account email and initial password securely.
5. Wait briefly for each supplier account to sync to the supply service.
6. Open **Purchase orders** and create a PO by selecting an active supplier, item description, and positive whole-number quantity.

The system generates a PO number. Admin can review order status, ordered quantity, and the total quantity received.

### 4.2 Supplier fulfilment

1. Sign in using the supplier account created by admin.
2. Open **Open orders** to see POs assigned to that supplier.
3. Choose an order and enter a positive whole-number batch quantity that does not exceed the currently available quantity.
4. Create the batch. The system assigns a batch number and unique barcode.
5. Open **My batches** to view the generated barcode and batch status.
6. Mark the prepared batch as dispatched when it leaves the supplier.
7. Present the barcode with the physical shipment at the receiving gate.

The available PO quantity excludes quantities already reserved by prepared/dispatched batches and units already approved as received. Supplier screens do not reveal another supplier's orders or batches.

### 4.3 Gate inspection

1. Sign in using a gate-security account.
2. Open **Gate inspection**. The queue contains dispatched batches awaiting a decision.
3. Enter or paste the barcode, or select a delivery from the queue.
4. Verify the batch number, PO, item, supplier, and declared quantity.
5. Approve a conforming delivery, or reject it and enter a reason. The Gate service records the decision and submits it for asynchronous processing by Supply.

The gate decision is final for that batch. Gate confirms that the decision was recorded; the batch and PO status may take a short moment to update while Supply processes the RabbitMQ event. A processed batch cannot be approved or rejected again. Approved quantity is reflected in the PO after Supply applies the event. A rejected batch contributes no supplied quantity and releases its reserved quantity so the supplier can plan a replacement.

## 5. Statuses and business rules

### Purchase order

| Status | Meaning |
|---|---|
| `open` | The PO has quantity remaining to be received or fulfilled. |
| `complete` | Approved batches have brought supplied quantity to the ordered quantity. |

### Batch

| Status | Meaning |
|---|---|
| `prepared` | Created by the supplier, barcode assigned, not yet dispatched. |
| `dispatched` | Supplier has dispatched it; it is eligible for gate inspection and reserves PO quantity. |
| `approved` | Gate accepted it; its quantity has been added to the PO supplied quantity. |
| `rejected` | Gate declined it; reason is saved and supplied quantity is unchanged. |

### Validation and decisions

- PO quantity and batch quantity must be positive whole numbers.
- A batch can be created only against an open PO assigned to the signed-in supplier.
- Prepared and dispatched batches reserve quantity against that PO.
- Approved quantity cannot take a PO beyond its ordered quantity.
- Only a dispatched batch can receive a gate decision.
- Rejection requires a reason.
- Only the supplier who owns a prepared batch can dispatch it.
- User email must be valid and unique. User-created passwords must have at least 12 characters.
- Only admin can create supplier/gate accounts and purchase orders.

## 6. Screens and information

### Overview

Role-aware dashboard with summary metrics and recent activity. Counts are based on the records visible to that role.

### Purchase orders / Open orders

Shows PO number, item, quantity ordered, quantity received, and status. Admin additionally sees the supplier and can create POs. Suppliers can create batches from open orders with remaining available quantity.

### User management

Admin can create supplier or gate-security accounts and view user name, email, role, active status, and creation date. Password hashes are never shown.

### My batches

Supplier sees each batch's PO, item, quantity, lifecycle status, and barcode. A prepared batch has a dispatch action; after dispatch it is available for gate inspection.

### Gate inspection

Gate users see the live dispatch queue, can look up delivery details using a barcode string, and can record approval/rejection. The Gate service keeps the gate decision record and sends it to Supply asynchronously. Rejection reasons are retained and displayed in batch details after the event has been applied.

## 7. Barcode behavior

Each created batch has a unique barcode value in the database. The web app renders this value as a CODE128 barcode for display/printing. In the current MVP, gate lookup supports manual barcode entry/paste and selecting a batch from the queue. Camera-based scanning and dedicated scanner hardware integration are not included; a keyboard-wedge scanner that types into the barcode input may work as keyboard input.

## 8. User-visible errors and expected recovery

| Situation | Expected result |
|---|---|
| Wrong email/password or inactive account | Sign-in is rejected. |
| Supplier account has not yet synced to supply | PO creation reports that the supplier is not synced; retry after a short wait. |
| Batch quantity is larger than PO quantity remaining | Batch creation is rejected; reduce quantity or use another open PO. |
| Unknown barcode | Gate sees a not-found message and can retry the value. |
| Batch is not dispatched or has already been processed | Decision is rejected; refresh the gate queue/details. |
| Rejection has no reason | Gate decision is rejected; enter a reason before submitting. |
| Gate cannot reach Supply or RabbitMQ | The operation reports a service error, or remains accepted in Gate while publishing retries. Supply status may lag until the event is processed. |
| API service is unavailable | The operation shows an error; retry after the service recovers. |

## 9. Current functional exclusions

The current release does not provide PO editing/cancellation, partial acceptance of a single batch, supplier self-service registration, password reset/change, user deactivation UI, camera scanning, attachments/photos, shipment tracking, notifications, audit-history screens, or multi-currency/pricing. A rejection applies to the whole batch; a partial delivery must be represented as separate batches.
