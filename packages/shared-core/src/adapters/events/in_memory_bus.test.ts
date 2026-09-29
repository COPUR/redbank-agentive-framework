import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Topics } from '../../ports/events';
import { InMemoryEventBus } from './in_memory_bus';

describe('InMemoryEventBus', () => {
    it('delivers to subscribers, keeps history and isolates handler failures', async () => {
        const bus = new InMemoryEventBus({ producer: 'agent5' });
        const received: string[] = [];
        await bus.subscribe(Topics.CMDB_CDC, () => {
            throw new Error('handler exploded');
        });
        const unsubscribe = await bus.subscribe<{ component: string }>(Topics.CMDB_CDC, (event) => {
            received.push(event.payload.component);
        });

        const event = await bus.publish(Topics.CMDB_CDC, 'cmdb.component.discovered', { component: 'Cards_Domain_Oracle_DB' }, { key: 'cards' });

        assert.deepEqual(received, ['Cards_Domain_Oracle_DB']);
        assert.equal(event.producer, 'agent5');
        assert.equal(event.key, 'cards');
        // The failing handler's event went to the dead-letter topic with the error; delivery continued.
        assert.equal(bus.history.length, 2);
        const dead = bus.history.find((entry) => entry.topic === Topics.DEAD_LETTER)!;
        assert.equal(dead.type, 'event.dead-lettered');
        assert.deepEqual(dead.payload, { event, consumer: 'agent5', error: 'handler exploded', failedAt: (dead.payload as { failedAt: string }).failedAt });
        assert.equal(dead.key, 'cards');

        unsubscribe();
        await bus.publish(Topics.CMDB_CDC, 'cmdb.component.discovered', { component: 'other' });
        assert.deepEqual(received, ['Cards_Domain_Oracle_DB']);

        await bus.close();
        await assert.rejects(bus.publish(Topics.CMDB_CDC, 't', {}), /closed/);
    });

    it('never dead-letters a dead letter', async () => {
        const bus = new InMemoryEventBus({ producer: 'auditor' });
        await bus.subscribe(Topics.DEAD_LETTER, () => {
            throw new Error('dead-letter consumer broken');
        });
        await bus.subscribe(Topics.CMDB_CDC, () => {
            throw new Error('first failure');
        });
        await bus.publish(Topics.CMDB_CDC, 'x', {});
        assert.deepEqual(bus.history.map((entry) => entry.topic), [Topics.CMDB_CDC, Topics.DEAD_LETTER], 'exactly one dead letter, no loop');
    });
});
