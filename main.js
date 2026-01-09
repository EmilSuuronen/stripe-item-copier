/**
 * sync-stripe-catalog.js
 *
 * Safe to rerun:
 * - Uses metadata.source_*_id to detect already-copied objects
 * - Uses deterministic idempotency keys on creates
 * - Skips already-attached entitlements features
 *
 * Requires:
 *   npm i stripe dotenv
 *   .env with LIVE_STRIPE_KEY and TARGET_STRIPE_KEY
 */

require("dotenv").config();
const Stripe = require("stripe");

const liveKey = process.env.LIVE_STRIPE_KEY;
const targetKey = process.env.TARGET_STRIPE_KEY;

if (!liveKey || !targetKey) {
    console.error("Missing LIVE_STRIPE_KEY or TARGET_STRIPE_KEY in .env.");
    process.exit(1);
}

const apiVersion = process.env.STRIPE_API_VERSION;

const stripeLive = new Stripe(liveKey, apiVersion ? { apiVersion } : undefined);
const stripeTarget = new Stripe(
    targetKey,
    apiVersion ? { apiVersion } : undefined
);

async function listAll(listFn, params = {}) {
    let out = [];
    let starting_after = undefined;

    while (true) {
        const page = await listFn({
            ...params,
            limit: 100,
            ...(starting_after ? { starting_after } : {}),
        });
        out = out.concat(page.data);
        if (!page.has_more) break;
        starting_after = page.data[page.data.length - 1].id;
    }
    return out;
}

function mergeMetadata(original = {}, additions = {}) {
    return { ...(original || {}), ...additions };
}

/**
 * Stripe create endpoints allow ONLY ONE of:
 * - unit_amount (integer)
 * - unit_amount_decimal (string)
 *
 * Prefer unit_amount_decimal if present (covers fractional & large amounts safely).
 */
function setSingleUnitAmount(targetParams, src) {
    const dec = src.unit_amount_decimal;
    const intAmt = src.unit_amount;

    // Normalize Stripe "null" vs undefined cases
    const hasDec = dec !== null && dec !== undefined && dec !== "";
    const hasInt = intAmt !== null && intAmt !== undefined;

    if (hasDec) {
        targetParams.unit_amount_decimal = dec;
        // ensure we do NOT set unit_amount
        delete targetParams.unit_amount;
    } else if (hasInt) {
        targetParams.unit_amount = intAmt;
        delete targetParams.unit_amount_decimal;
    } else {
        // neither present (possible for custom_unit_amount prices)
        delete targetParams.unit_amount;
        delete targetParams.unit_amount_decimal;
    }
}

function setSingleTierAmounts(tier) {
    const out = { up_to: tier.up_to };

    const hasUnitDec =
        tier.unit_amount_decimal !== null &&
        tier.unit_amount_decimal !== undefined &&
        tier.unit_amount_decimal !== "";
    const hasUnitInt = tier.unit_amount !== null && tier.unit_amount !== undefined;

    const hasFlatDec =
        tier.flat_amount_decimal !== null &&
        tier.flat_amount_decimal !== undefined &&
        tier.flat_amount_decimal !== "";
    const hasFlatInt = tier.flat_amount !== null && tier.flat_amount !== undefined;

    if (hasUnitDec) out.unit_amount_decimal = tier.unit_amount_decimal;
    else if (hasUnitInt) out.unit_amount = tier.unit_amount;

    if (hasFlatDec) out.flat_amount_decimal = tier.flat_amount_decimal;
    else if (hasFlatInt) out.flat_amount = tier.flat_amount;

    return out;
}

async function main() {
    console.log("1) Fetching live products...");
    const liveProducts = await listAll(
        stripeLive.products.list.bind(stripeLive.products),
        {}
    );
    console.log(`Found ${liveProducts.length} products in live.`);

    // Build a map of already-copied products in target: source_product_id -> targetProduct
    console.log("2) Loading existing target products...");
    const existingTargetProducts = await listAll(
        stripeTarget.products.list.bind(stripeTarget.products),
        {} // do NOT filter by active; you want stable reruns even if objects are inactive
    );

    const targetProductBySourceId = new Map();
    for (const tp of existingTargetProducts) {
        const srcId = tp.metadata?.source_product_id;
        if (srcId) targetProductBySourceId.set(srcId, tp);
    }

    const productIdMap = new Map(); // live product id -> target product id

    console.log("2) Creating products in target...");
    for (const p of liveProducts) {
        const already = targetProductBySourceId.get(p.id);
        if (already) {
            productIdMap.set(p.id, already.id);
            console.log(`- Product exists: ${p.name} (${p.id} -> ${already.id})`);
            continue;
        }

        const createParams = {
            name: p.name,
            active: p.active,
            description: p.description || undefined,
            images: p.images?.length ? p.images : undefined,
            statement_descriptor: p.statement_descriptor || undefined,
            unit_label: p.unit_label || undefined,
            url: p.url || undefined,
            shippable: typeof p.shippable === "boolean" ? p.shippable : undefined,
            package_dimensions: p.package_dimensions || undefined,
            tax_code: p.tax_code || undefined,
            metadata: mergeMetadata(p.metadata, { source_product_id: p.id }),
            marketing_features:
                Array.isArray(p.marketing_features) && p.marketing_features.length
                    ? p.marketing_features.map((f) => ({ name: f.name }))
                    : undefined,
        };

        const created = await stripeTarget.products.create(createParams, {
            idempotencyKey: `catalog-copy-product-${p.id}`,
        });

        targetProductBySourceId.set(p.id, created);
        productIdMap.set(p.id, created.id);
        console.log(`- Created product: ${p.name} (${p.id} -> ${created.id})`);
    }

    console.log("3) Copying prices...");
    for (const [liveProdId, targetProdId] of productIdMap.entries()) {
        const livePrices = await listAll(
            stripeLive.prices.list.bind(stripeLive.prices),
            { product: liveProdId, expand: ["data.tiers"] }
        );

        // Build map of existing target prices by source_price_id (metadata)
        const existingTargetPrices = await listAll(
            stripeTarget.prices.list.bind(stripeTarget.prices),
            { product: targetProdId } // again, don't filter by active; reruns should be stable
        );
        const targetPriceBySourceId = new Map();
        for (const tp of existingTargetPrices) {
            const srcId = tp.metadata?.source_price_id;
            if (srcId) targetPriceBySourceId.set(srcId, tp);
        }

        for (const pr of livePrices) {
            const already = targetPriceBySourceId.get(pr.id);
            if (already) {
                console.log(`  - Price exists: ${pr.id} -> ${already.id}`);
                continue;
            }

            const priceParams = {
                product: targetProdId,
                active: pr.active,
                currency: pr.currency,
                nickname: pr.nickname || undefined,
                lookup_key: pr.lookup_key || undefined,
                tax_behavior: pr.tax_behavior || undefined,
                billing_scheme: pr.billing_scheme || undefined,
                tiers_mode: pr.tiers_mode || undefined,
                metadata: mergeMetadata(pr.metadata, {
                    source_price_id: pr.id,
                    source_product_id: liveProdId,
                }),
            };

            // One-time vs recurring
            if (pr.recurring) {
                priceParams.recurring = {
                    interval: pr.recurring.interval,
                    interval_count: pr.recurring.interval_count,
                    usage_type: pr.recurring.usage_type,
                    aggregate_usage: pr.recurring.aggregate_usage || undefined,
                    trial_period_days: pr.recurring.trial_period_days || undefined,
                };
            }

            // Custom amount prices (if you use them)
            if (pr.custom_unit_amount) {
                priceParams.custom_unit_amount = {
                    enabled: pr.custom_unit_amount.enabled,
                    minimum: pr.custom_unit_amount.minimum ?? undefined,
                    maximum: pr.custom_unit_amount.maximum ?? undefined,
                    preset: pr.custom_unit_amount.preset ?? undefined,
                };
            }

            if (pr.billing_scheme === "tiered" && Array.isArray(pr.tiers)) {
                priceParams.tiers = pr.tiers.map(setSingleTierAmounts);
            } else {
                // Standard per-unit price: set exactly one of unit_amount/unit_amount_decimal
                setSingleUnitAmount(priceParams, pr);

                // Optional: transform_quantity
                if (pr.transform_quantity) {
                    priceParams.transform_quantity = pr.transform_quantity;
                }
            }

            const created = await stripeTarget.prices.create(priceParams, {
                idempotencyKey: `catalog-copy-price-${pr.id}`,
            });

            targetPriceBySourceId.set(pr.id, created);
            console.log(`  - Created price: ${pr.id} -> ${created.id}`);
        }
    }

    console.log("4) Copying Entitlements features (if enabled)...");
    let liveFeatures = [];
    try {
        liveFeatures = await listAll(
            stripeLive.entitlements.features.list.bind(stripeLive.entitlements.features),
            {}
        );
    } catch {
        console.log("  - Entitlements not enabled or not accessible. Skipping.");
    }

    const targetFeatureByLookupKey = new Map();
    const targetFeatureBySourceId = new Map();

    if (liveFeatures.length) {
        const targetFeatures = await listAll(
            stripeTarget.entitlements.features.list.bind(stripeTarget.entitlements.features),
            {}
        );
        for (const f of targetFeatures) {
            targetFeatureByLookupKey.set(f.lookup_key, f);
            const srcId = f.metadata?.source_feature_id;
            if (srcId) targetFeatureBySourceId.set(srcId, f);
        }

        for (const f of liveFeatures) {
            // Prefer lookup_key matching; fall back to source_feature_id if present
            const already =
                targetFeatureByLookupKey.get(f.lookup_key) ||
                targetFeatureBySourceId.get(f.id);

            if (already) {
                console.log(`  - Feature exists: ${f.lookup_key}`);
                continue;
            }

            const created = await stripeTarget.entitlements.features.create(
                {
                    lookup_key: f.lookup_key,
                    name: f.name,
                    metadata: mergeMetadata(f.metadata, { source_feature_id: f.id }),
                },
                { idempotencyKey: `catalog-copy-feature-${f.id}` }
            );

            targetFeatureByLookupKey.set(created.lookup_key, created);
            targetFeatureBySourceId.set(f.id, created);
            console.log(`  - Created feature: ${f.lookup_key} (${f.id} -> ${created.id})`);
        }
    }

    console.log("5) Copying product<->feature attachments...");
    if (targetFeatureByLookupKey.size) {
        for (const [liveProdId, targetProdId] of productIdMap.entries()) {
            // List live attachments
            let liveAttachments = [];
            try {
                liveAttachments = await listAll(
                    (params) => stripeLive.products.listFeatures(liveProdId, params),
                    {}
                );
            } catch {
                console.log(`  - Could not list live features for product ${liveProdId}. Skipping.`);
                continue;
            }

            // List existing target attachments ONCE and skip duplicates
            let targetAttachments = [];
            try {
                targetAttachments = await listAll(
                    (params) => stripeTarget.products.listFeatures(targetProdId, params),
                    {}
                );
            } catch {
                // If this fails, we can still attempt to attach; idempotencyKey helps.
                targetAttachments = [];
            }

            const alreadyAttachedLookupKeys = new Set(
                targetAttachments
                    .map((a) => a.entitlement_feature?.lookup_key)
                    .filter(Boolean)
            );

            for (const a of liveAttachments) {
                const lk = a.entitlement_feature?.lookup_key;
                if (!lk) continue;
                if (alreadyAttachedLookupKeys.has(lk)) {
                    console.log(`  - Attachment exists: ${lk} already on ${targetProdId}`);
                    continue;
                }

                const targetFeature = targetFeatureByLookupKey.get(lk);
                if (!targetFeature) continue;

                await stripeTarget.products.createFeature(
                    targetProdId,
                    { entitlement_feature: targetFeature.id },
                    { idempotencyKey: `catalog-copy-attach-${liveProdId}-${lk}` }
                );

                alreadyAttachedLookupKeys.add(lk);
                console.log(`  - Attached feature ${lk} to target product ${targetProdId}`);
            }
        }
    }

    console.log("Done.");
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
