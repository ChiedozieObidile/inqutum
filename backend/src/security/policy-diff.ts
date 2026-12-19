/**
 * Policy diff preview for configuration changes (#540).
 *
 * Since Quittance uses wallet-based identity with implicit seller-scoping
 * rather than explicit permission/RBAC systems, this module provides diff
 * previews for security-sensitive configuration changes:
 * - CORS origin policies (what frontend origins can call the API)
 * - Feature flags (simulation mode, rate limiting)
 * - Network configuration (Stellar network, Horizon endpoints)
 *
 * Usage:
 *   const diff = previewPolicyChanges(currentEnv, proposedEnv);
 *   if (diff.hasChanges) {
 *     console.log('Policy changes detected:', diff.summary);
 *     // Review before applying
 *   }
 */

import { configuredFrontendOrigins, simulationAllowed, corsOptions, type CorsOptions } from '../config/runtime';

export interface PolicyChange {
  field: string;
  category: 'security' | 'feature' | 'network' | 'other';
  before: any;
  after: any;
  impact: 'high' | 'medium' | 'low';
  description: string;
}

export interface PolicyDiff {
  hasChanges: boolean;
  timestamp: Date;
  changes: PolicyChange[];
  summary: {
    total: number;
    byCategory: Record<string, number>;
    byImpact: Record<string, number>;
  };
}

function normalizeEnv(env: Record<string, string | undefined>): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) {
      normalized[key] = value;
    }
  }
  return normalized;
}

/**
 * Compares CORS origin policies between two environments.
 */
function compareCorsOrigins(
  currentEnv: Record<string, string | undefined>,
  proposedEnv: Record<string, string | undefined>
): PolicyChange | null {
  const currentOrigins = configuredFrontendOrigins(currentEnv);
  const proposedOrigins = configuredFrontendOrigins(proposedEnv);

  const added = proposedOrigins.filter((o) => !currentOrigins.includes(o));
  const removed = currentOrigins.filter((o) => !proposedOrigins.includes(o));

  if (added.length === 0 && removed.length === 0) {
    return null;
  }

  return {
    field: 'FRONTEND_URL/FRONTEND_URLS',
    category: 'security',
    before: currentOrigins,
    after: proposedOrigins,
    impact: 'high',
    description: `CORS origins changed: ${added.length} added, ${removed.length} removed. ` +
                 `Added: ${added.join(', ') || 'none'}. Removed: ${removed.join(', ') || 'none'}.`,
  };
}

/**
 * Compares simulation feature flag.
 */
function compareSimulationFlag(
  currentEnv: Record<string, string | undefined>,
  proposedEnv: Record<string, string | undefined>
): PolicyChange | null {
  const currentAllowed = simulationAllowed(currentEnv);
  const proposedAllowed = simulationAllowed(proposedEnv);

  if (currentAllowed === proposedAllowed) {
    return null;
  }

  return {
    field: 'ALLOW_SIMULATE',
    category: 'security',
    before: currentAllowed,
    after: proposedAllowed,
    impact: proposedAllowed ? 'high' : 'medium',
    description: proposedAllowed
      ? 'Payment simulation ENABLED - allows bypassing real Stellar transactions. Should only be enabled in dev/test.'
      : 'Payment simulation DISABLED - all payments must be real Stellar transactions.',
  };
}

/**
 * Compares Stellar network configuration.
 */
function compareNetworkConfig(
  currentEnv: Record<string, string | undefined>,
  proposedEnv: Record<string, string | undefined>
): PolicyChange | null {
  const currentNetwork = (currentEnv.STELLAR_NETWORK || 'TESTNET').toUpperCase();
  const proposedNetwork = (proposedEnv.STELLAR_NETWORK || 'TESTNET').toUpperCase();

  if (currentNetwork === proposedNetwork) {
    return null;
  }

  return {
    field: 'STELLAR_NETWORK',
    category: 'network',
    before: currentNetwork,
    after: proposedNetwork,
    impact: 'high',
    description: `Stellar network changing from ${currentNetwork} to ${proposedNetwork}. ` +
                 `This affects which blockchain network invoices are verified against.`,
  };
}

/**
 * Compares Horizon URL configuration.
 */
function compareHorizonUrl(
  currentEnv: Record<string, string | undefined>,
  proposedEnv: Record<string, string | undefined>
): PolicyChange | null {
  const currentUrl = currentEnv.STELLAR_HORIZON_URL || '';
  const proposedUrl = proposedEnv.STELLAR_HORIZON_URL || '';

  if (currentUrl === proposedUrl) {
    return null;
  }

  return {
    field: 'STELLAR_HORIZON_URL',
    category: 'network',
    before: currentUrl || '(default)',
    after: proposedUrl || '(default)',
    impact: 'medium',
    description: `Horizon URL changing. This affects which Stellar API endpoint is used for transaction verification.`,
  };
}

/**
 * Compares database configuration.
 */
function compareDatabaseUrl(
  currentEnv: Record<string, string | undefined>,
  proposedEnv: Record<string, string | undefined>
): PolicyChange | null {
  const currentUrl = currentEnv.DATABASE_URL;
  const proposedUrl = proposedEnv.DATABASE_URL;

  if (!currentUrl && !proposedUrl) {
    return null;
  }

  // Don't expose full URLs, just show if changed
  const currentMasked = currentUrl ? '***' + currentUrl.slice(-20) : '(not set)';
  const proposedMasked = proposedUrl ? '***' + proposedUrl.slice(-20) : '(not set)';

  if (currentUrl === proposedUrl) {
    return null;
  }

  return {
    field: 'DATABASE_URL',
    category: 'other',
    before: currentMasked,
    after: proposedMasked,
    impact: 'high',
    description: `Database connection string changed. This affects which database the application connects to.`,
  };
}

/**
 * Previews policy changes between current and proposed environment configurations.
 *
 * @param currentEnv - Current environment variables
 * @param proposedEnv - Proposed environment variables
 * @returns Diff showing all policy changes with impact assessment
 */
export function previewPolicyChanges(
  currentEnv: Record<string, string | undefined>,
  proposedEnv: Record<string, string | undefined>
): PolicyDiff {
  const changes: PolicyChange[] = [];

  // Compare all policy-relevant configuration
  const comparisons = [
    compareCorsOrigins(currentEnv, proposedEnv),
    compareSimulationFlag(currentEnv, proposedEnv),
    compareNetworkConfig(currentEnv, proposedEnv),
    compareHorizonUrl(currentEnv, proposedEnv),
    compareDatabaseUrl(currentEnv, proposedEnv),
  ];

  for (const change of comparisons) {
    if (change !== null) {
      changes.push(change);
    }
  }

  const byCategory: Record<string, number> = {};
  const byImpact: Record<string, number> = {};

  for (const change of changes) {
    byCategory[change.category] = (byCategory[change.category] || 0) + 1;
    byImpact[change.impact] = (byImpact[change.impact] || 0) + 1;
  }

  return {
    hasChanges: changes.length > 0,
    timestamp: new Date(),
    changes,
    summary: {
      total: changes.length,
      byCategory,
      byImpact,
    },
  };
}

/**
 * Formats a policy diff for console output.
 */
export function formatPolicyDiff(diff: PolicyDiff): string {
  if (!diff.hasChanges) {
    return '✅ No policy changes detected.';
  }

  const lines: string[] = [];
  lines.push('');
  lines.push('='.repeat(70));
  lines.push('⚠️  POLICY CHANGES DETECTED');
  lines.push('='.repeat(70));
  lines.push('');
  lines.push(`Total changes: ${diff.summary.total}`);
  lines.push(`By impact: High (${diff.summary.byImpact.high || 0}), Medium (${diff.summary.byImpact.medium || 0}), Low (${diff.summary.byImpact.low || 0})`);
  lines.push(`By category: Security (${diff.summary.byCategory.security || 0}), Network (${diff.summary.byCategory.network || 0}), Feature (${diff.summary.byCategory.feature || 0}), Other (${diff.summary.byCategory.other || 0})`);
  lines.push('');

  // Group by impact level
  const highImpact = diff.changes.filter((c) => c.impact === 'high');
  const mediumImpact = diff.changes.filter((c) => c.impact === 'medium');
  const lowImpact = diff.changes.filter((c) => c.impact === 'low');

  if (highImpact.length > 0) {
    lines.push('🔴 HIGH IMPACT CHANGES:');
    lines.push('');
    for (const change of highImpact) {
      lines.push(`  Field: ${change.field}`);
      lines.push(`  Category: ${change.category}`);
      lines.push(`  Before: ${JSON.stringify(change.before)}`);
      lines.push(`  After: ${JSON.stringify(change.after)}`);
      lines.push(`  Description: ${change.description}`);
      lines.push('');
    }
  }

  if (mediumImpact.length > 0) {
    lines.push('🟡 MEDIUM IMPACT CHANGES:');
    lines.push('');
    for (const change of mediumImpact) {
      lines.push(`  Field: ${change.field}`);
      lines.push(`  Before: ${JSON.stringify(change.before)}`);
      lines.push(`  After: ${JSON.stringify(change.after)}`);
      lines.push(`  Description: ${change.description}`);
      lines.push('');
    }
  }

  if (lowImpact.length > 0) {
    lines.push('🟢 LOW IMPACT CHANGES:');
    lines.push('');
    for (const change of lowImpact) {
      lines.push(`  Field: ${change.field}: ${change.description}`);
      lines.push('');
    }
  }

  lines.push('='.repeat(70));
  lines.push('⚠️  Review these changes carefully before applying.');
  lines.push('='.repeat(70));
  lines.push('');

  return lines.join('\n');
}

/**
 * CLI entry point for policy diff preview.
 * Usage: node dist/security/policy-diff.js path/to/proposed.env
 */
export async function main() {
  const proposedEnvFile = process.argv[2];

  if (!proposedEnvFile) {
    console.error('Usage: npm run preview:policy-diff path/to/proposed.env');
    process.exit(1);
  }

  // Load proposed environment from file
  const fs = await import('fs');
  const path = await import('path');

  if (!fs.existsSync(proposedEnvFile)) {
    console.error(`Error: File not found: ${proposedEnvFile}`);
    process.exit(1);
  }

  const proposedContent = fs.readFileSync(proposedEnvFile, 'utf-8');
  const proposedEnv: Record<string, string> = {};

  for (const line of proposedContent.split('\n')) {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith('#')) {
      const [key, ...valueParts] = trimmed.split('=');
      if (key) {
        proposedEnv[key] = valueParts.join('=').replace(/^["']|["']$/g, '');
      }
    }
  }

  const currentEnv = process.env;
  const diff = previewPolicyChanges(currentEnv, proposedEnv);

  console.log(formatPolicyDiff(diff));

  // Exit with status 1 if there are high-impact changes (requires explicit review)
  const hasHighImpact = diff.changes.some((c) => c.impact === 'high');
  process.exit(hasHighImpact ? 1 : 0);
}

// Run if executed directly
if (require.main === module) {
  main().catch((error) => {
    console.error('Fatal error:', error);
    process.exit(2);
  });
}

