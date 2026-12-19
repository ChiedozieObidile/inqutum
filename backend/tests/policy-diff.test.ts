/**
 * Tests for policy diff preview functionality (#540).
 */

import { strict as assert } from 'assert';
import { describe, it } from 'node:test';
import { previewPolicyChanges, formatPolicyDiff } from '../src/security/policy-diff';

describe('Policy Diff Preview', () => {
  describe('CORS origin changes', () => {
    it('should detect added origins', () => {
      const currentEnv = {
        FRONTEND_URL: 'https://app.example.com',
      };
      const proposedEnv = {
        FRONTEND_URL: 'https://app.example.com',
        FRONTEND_URLS: 'https://app2.example.com',
      };

      const diff = previewPolicyChanges(currentEnv, proposedEnv);

      assert.ok(diff.hasChanges, 'Should detect changes');
      assert.equal(diff.changes.length, 1, 'Should have one change');
      assert.equal(diff.changes[0].field, 'FRONTEND_URL/FRONTEND_URLS');
      assert.equal(diff.changes[0].category, 'security');
      assert.equal(diff.changes[0].impact, 'high');
    });

    it('should detect removed origins', () => {
      const currentEnv = {
        FRONTEND_URLS: 'https://app.example.com,https://app2.example.com',
      };
      const proposedEnv = {
        FRONTEND_URL: 'https://app.example.com',
      };

      const diff = previewPolicyChanges(currentEnv, proposedEnv);

      assert.ok(diff.hasChanges);
      assert.ok(diff.changes[0].description.includes('removed'));
    });

    it('should not detect changes when origins are the same', () => {
      const env = {
        FRONTEND_URL: 'https://app.example.com',
      };

      const diff = previewPolicyChanges(env, env);

      assert.ok(!diff.hasChanges, 'Should not detect changes');
      assert.equal(diff.changes.length, 0);
    });
  });

  describe('Simulation flag changes', () => {
    it('should detect enabling simulation (high impact)', () => {
      const currentEnv = {
        NODE_ENV: 'development',
        ALLOW_SIMULATE: 'false',
      };
      const proposedEnv = {
        NODE_ENV: 'development',
        ALLOW_SIMULATE: 'true',
      };

      const diff = previewPolicyChanges(currentEnv, proposedEnv);

      assert.ok(diff.hasChanges);
      const simChange = diff.changes.find((c) => c.field === 'ALLOW_SIMULATE');
      assert.ok(simChange, 'Should find simulation change');
      assert.equal(simChange!.impact, 'high', 'Enabling simulation should be high impact');
      assert.ok(simChange!.description.includes('ENABLED'));
    });

    it('should detect disabling simulation (medium impact)', () => {
      const currentEnv = {
        NODE_ENV: 'development',
        ALLOW_SIMULATE: 'true',
      };
      const proposedEnv = {
        NODE_ENV: 'development',
        ALLOW_SIMULATE: 'false',
      };

      const diff = previewPolicyChanges(currentEnv, proposedEnv);

      assert.ok(diff.hasChanges);
      const simChange = diff.changes.find((c) => c.field === 'ALLOW_SIMULATE');
      assert.equal(simChange!.impact, 'medium', 'Disabling simulation should be medium impact');
      assert.ok(simChange!.description.includes('DISABLED'));
    });
  });

  describe('Network configuration changes', () => {
    it('should detect network changes', () => {
      const currentEnv = {
        STELLAR_NETWORK: 'TESTNET',
      };
      const proposedEnv = {
        STELLAR_NETWORK: 'PUBLIC',
      };

      const diff = previewPolicyChanges(currentEnv, proposedEnv);

      assert.ok(diff.hasChanges);
      const netChange = diff.changes.find((c) => c.field === 'STELLAR_NETWORK');
      assert.ok(netChange);
      assert.equal(netChange!.impact, 'high');
      assert.equal(netChange!.before, 'TESTNET');
      assert.equal(netChange!.after, 'PUBLIC');
    });

    it('should detect Horizon URL changes', () => {
      const currentEnv = {
        STELLAR_HORIZON_URL: 'https://horizon-testnet.stellar.org',
      };
      const proposedEnv = {
        STELLAR_HORIZON_URL: 'https://horizon.stellar.org',
      };

      const diff = previewPolicyChanges(currentEnv, proposedEnv);

      assert.ok(diff.hasChanges);
      const urlChange = diff.changes.find((c) => c.field === 'STELLAR_HORIZON_URL');
      assert.ok(urlChange);
      assert.equal(urlChange!.impact, 'medium');
    });
  });

  describe('Database configuration changes', () => {
    it('should detect database URL changes (masked)', () => {
      const currentEnv = {
        DATABASE_URL: 'postgresql://user:pass@localhost:5432/dbname',
      };
      const proposedEnv = {
        DATABASE_URL: 'postgresql://user:pass@newhost:5432/dbname',
      };

      const diff = previewPolicyChanges(currentEnv, proposedEnv);

      assert.ok(diff.hasChanges);
      const dbChange = diff.changes.find((c) => c.field === 'DATABASE_URL');
      assert.ok(dbChange);
      assert.equal(dbChange!.impact, 'high');
      // Should mask the URLs
      assert.ok(dbChange!.before.includes('***'));
      assert.ok(dbChange!.after.includes('***'));
    });
  });

  describe('Multiple changes', () => {
    it('should detect and categorize multiple changes', () => {
      const currentEnv = {
        FRONTEND_URL: 'https://app.example.com',
        NODE_ENV: 'development',
        ALLOW_SIMULATE: 'false',
        STELLAR_NETWORK: 'TESTNET',
      };
      const proposedEnv = {
        FRONTEND_URLS: 'https://app.example.com,https://app2.example.com',
        NODE_ENV: 'development',
        ALLOW_SIMULATE: 'true',
        STELLAR_NETWORK: 'PUBLIC',
      };

      const diff = previewPolicyChanges(currentEnv, proposedEnv);

      assert.ok(diff.hasChanges);
      assert.equal(diff.changes.length, 3, 'Should detect 3 changes');
      assert.equal(diff.summary.total, 3);
      assert.ok(diff.summary.byCategory.security! > 0);
      assert.ok(diff.summary.byCategory.network! > 0);
      assert.ok(diff.summary.byImpact.high! > 0);
    });
  });

  describe('Format output', () => {
    it('should format no changes message', () => {
      const env = {
        FRONTEND_URL: 'https://app.example.com',
      };
      const diff = previewPolicyChanges(env, env);
      const formatted = formatPolicyDiff(diff);

      assert.ok(formatted.includes('No policy changes'));
    });

    it('should format changes with impact levels', () => {
      const currentEnv = {
        FRONTEND_URL: 'https://app.example.com',
      };
      const proposedEnv = {
        FRONTEND_URLS: 'https://app.example.com,https://app2.example.com',
      };
      const diff = previewPolicyChanges(currentEnv, proposedEnv);
      const formatted = formatPolicyDiff(diff);

      assert.ok(formatted.includes('POLICY CHANGES DETECTED'));
      assert.ok(formatted.includes('HIGH IMPACT'));
      assert.ok(formatted.includes('Total changes: 1'));
    });
  });
});

