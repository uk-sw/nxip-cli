import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { ListHostedZonesCommand, ListResourceRecordSetsCommand, Route53Client } from '@aws-sdk/client-route-53';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { discoverRoute53Records, unescapeRoute53Name } from '../src/public-ip/dns/route53.js';

// The real Route53Client with send() answered from the fixtures below, the
// way the EC2 discovery tests mock EC2. No test reaches AWS.
const route53 = mockClient(Route53Client);
const sts = mockClient(STSClient);
const ACCOUNT = '111122223333';

const PUBLIC = { Id: '/hostedzone/ZPUBLIC', Name: 'example.com.', Config: { PrivateZone: false }, CallerReference: 'a' };
const SECOND = { Id: '/hostedzone/ZSECOND', Name: 'example.org.', Config: { PrivateZone: false }, CallerReference: 'b' };
const PRIVATE = { Id: '/hostedzone/ZPRIVATE', Name: 'internal.example.com.', Config: { PrivateZone: true }, CallerReference: 'c' };

describe('Route 53 DNS discovery', () => {
  beforeEach(() => {
    route53.reset();
    sts.reset();
    sts.on(GetCallerIdentityCommand).resolves({ Account: ACCOUNT });
    // Two pages of zones, to prove NextMarker is followed.
    route53.on(ListHostedZonesCommand).resolves({ HostedZones: [PUBLIC, PRIVATE], IsTruncated: true, NextMarker: 'm2', Marker: '', MaxItems: 100 });
    route53.on(ListHostedZonesCommand, { Marker: 'm2' }).resolves({ HostedZones: [SECOND], IsTruncated: false, Marker: 'm2', MaxItems: 100 });
    route53.on(ListResourceRecordSetsCommand, { HostedZoneId: 'ZPUBLIC' }).resolves({
      IsTruncated: true,
      NextRecordName: 'www.example.com.',
      NextRecordType: 'CNAME',
      MaxItems: 100,
      ResourceRecordSets: [
        { Name: 'example.com.', Type: 'A', TTL: 300, ResourceRecords: [{ Value: '18.130.0.1' }, { Value: '18.130.0.2' }] },
        { Name: 'example.com.', Type: 'TXT', TTL: 300, ResourceRecords: [{ Value: '"google-site-verification=secret"' }] },
        { Name: 'example.com.', Type: 'MX', TTL: 300, ResourceRecords: [{ Value: '10 mail.example.com.' }] },
        // An alias to a load balancer: no values, no TTL.
        { Name: 'App.Example.com.', Type: 'A', AliasTarget: { DNSName: 'dualstack.web-1.eu-west-2.elb.amazonaws.com.', HostedZoneId: 'ZELB', EvaluateTargetHealth: false } },
        { Name: '\\052.example.com.', Type: 'AAAA', TTL: 60, ResourceRecords: [{ Value: '2600:1F18:0:0::1' }] },
        // Two weighted record sets carrying the same value: one record.
        { Name: 'w.example.com.', Type: 'A', SetIdentifier: 'one', Weight: 1, TTL: 60, ResourceRecords: [{ Value: '3.8.0.1' }] },
        { Name: 'w.example.com.', Type: 'A', SetIdentifier: 'two', Weight: 1, TTL: 60, ResourceRecords: [{ Value: '3.8.0.1' }] },
      ],
    });
    route53.on(ListResourceRecordSetsCommand, { HostedZoneId: 'ZPUBLIC', StartRecordName: 'www.example.com.', StartRecordType: 'CNAME' }).resolves({
      IsTruncated: false,
      MaxItems: 100,
      ResourceRecordSets: [{ Name: 'www.example.com.', Type: 'CNAME', TTL: 300, ResourceRecords: [{ Value: 'Web.Example.NET.' }] }],
    });
    route53.on(ListResourceRecordSetsCommand, { HostedZoneId: 'ZSECOND' }).resolves({
      IsTruncated: false,
      MaxItems: 100,
      ResourceRecordSets: [{ Name: 'example.org.', Type: 'A', TTL: 300, ResourceRecords: [{ Value: '20.0.0.9' }] }],
    });
    route53.on(ListResourceRecordSetsCommand, { HostedZoneId: 'ZPRIVATE' }).rejects(new Error('a private zone must never be read'));
  });
  afterEach(() => vi.restoreAllMocks());

  it('reads every public zone across pages, one record per value, and only A, AAAA and CNAME', async () => {
    const { records, scopes, warnings } = await discoverRoute53Records();
    expect(warnings).toEqual([]);
    expect(scopes).toEqual([{ provider: 'route53', scope: ACCOUNT, problem: null }]);
    const summary = records.map((r) => `${r.zoneId} ${r.name} ${r.type} ${r.target}`).sort();
    expect(summary).toEqual(
      [
        'ZPUBLIC example.com A 18.130.0.1',
        'ZPUBLIC example.com A 18.130.0.2',
        'ZPUBLIC app.example.com A dualstack.web-1.eu-west-2.elb.amazonaws.com',
        'ZPUBLIC *.example.com AAAA 2600:1f18::1',
        'ZPUBLIC w.example.com A 3.8.0.1',
        'ZPUBLIC www.example.com CNAME web.example.net',
        'ZSECOND example.org A 20.0.0.9',
      ].sort()
    );
    // Nothing from a TXT or MX record is carried at all.
    expect(JSON.stringify(records)).not.toMatch(/verification|mail\.example/);
  });

  it('skips private hosted zones without reading them', async () => {
    await discoverRoute53Records();
    const read = route53.commandCalls(ListResourceRecordSetsCommand).map((c) => c.args[0].input.HostedZoneId);
    expect(read).not.toContain('ZPRIVATE');
  });

  it('sends an alias the way the API documents: its DNS name as target and aliasTarget, no TTL', async () => {
    const { records } = await discoverRoute53Records();
    expect(records.find((r) => r.name === 'app.example.com')).toEqual({
      provider: 'route53',
      scope: ACCOUNT,
      zoneName: 'example.com',
      zoneId: 'ZPUBLIC',
      name: 'app.example.com',
      type: 'A',
      target: 'dualstack.web-1.eu-west-2.elb.amazonaws.com',
      aliasTarget: 'dualstack.web-1.eu-west-2.elb.amazonaws.com',
      ttl: null,
    });
    expect(records.find((r) => r.name === 'example.org')).toMatchObject({ aliasTarget: null, ttl: 300 });
  });

  it('names what is missing and how to skip it when the zones cannot be listed', async () => {
    route53.on(ListHostedZonesCommand).rejects(Object.assign(new Error('User is not authorized'), { name: 'AccessDenied' }));
    const { records, scopes, warnings } = await discoverRoute53Records();
    expect(records).toEqual([]);
    expect(scopes[0]?.problem).toMatch(/^could not list hosted zones: Access denied/);
    expect(warnings[0]).toMatch(/route53:ListHostedZones and route53:ListResourceRecordSets \(pass --no-dns to skip DNS\)/);
  });

  it('keeps the zones it could read when one cannot be, and marks the account as not whole', async () => {
    route53.on(ListResourceRecordSetsCommand, { HostedZoneId: 'ZSECOND' }).rejects(new Error('Rate exceeded'));
    const { records, scopes, warnings } = await discoverRoute53Records();
    expect(records.some((r) => r.zoneId === 'ZPUBLIC')).toBe(true);
    expect(records.some((r) => r.zoneId === 'ZSECOND')).toBe(false);
    expect(scopes[0]?.problem).toBe('1 hosted zone could not be read');
    expect(warnings).toEqual([`route53 ${ACCOUNT} zone example.org: Rate exceeded`]);
  });

  it('reads the records but marks the scope not uploadable when the account id is unknown', async () => {
    sts.on(GetCallerIdentityCommand).rejects(new Error('denied'));
    const { records, scopes } = await discoverRoute53Records();
    expect(records.length).toBeGreaterThan(0);
    expect(scopes[0]).toMatchObject({ scope: 'unknown', problem: expect.stringContaining('sts:GetCallerIdentity') });
  });

  it('turns Route 53 octal escapes back into characters', () => {
    expect(unescapeRoute53Name('\\052.example.com.')).toBe('*.example.com.');
  });
});
