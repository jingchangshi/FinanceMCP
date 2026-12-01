/** Concrete signed strategy release type accepted by the policy loader. */
export type SignedPolicyRelease = import('../ashare/strategyRelease.js').StrategyRelease;

/**
 * Active signed release generated from the pinned TactiCore submodule.
 * Verified by scripts/sync_tacticore_contracts.mjs (file SHA-256, canonical
 * content hash, and whitelist SHA-256); the import keeps the signed bytes here
 * rather than duplicating them in policy code.
 */
import {
  V3_ACTIVE_RELEASE as GENERATED_ACTIVE_RELEASE,
  V3_ACTIVE_RELEASE_CONTENT_HASH as GENERATED_ACTIVE_CONTENT_HASH,
  V3_ACTIVE_RELEASE_SHA256 as GENERATED_ACTIVE_FILE_SHA256,
  V3_ACTIVE_WHITELIST_SHA256 as GENERATED_WHITELIST_SHA256,
} from '../contracts/generated/v3ActiveBundle.js';

export const V3_ACTIVE_RELEASE: SignedPolicyRelease = GENERATED_ACTIVE_RELEASE;
export const V3_POLICY_ACTIVE_HASH = GENERATED_ACTIVE_CONTENT_HASH;
export const V3_ACTIVE_RELEASE_FILE_SHA256 = GENERATED_ACTIVE_FILE_SHA256;
export const V3_ACTIVE_WHITELIST_SHA256 = GENERATED_WHITELIST_SHA256;
