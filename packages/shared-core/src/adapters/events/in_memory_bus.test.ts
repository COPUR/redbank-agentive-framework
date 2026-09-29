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
        assert.equal(bus.history.length, 1);

        unsubscribe();
        await bus.publish(Topics.CMDB_CDC, 'cmdb.component.discovered', { component: 'other' });
        assert.deepEqual(received, ['Cards_Domain_Oracle_DB']);

        await bus.close();
        await assert.rejects(bus.publish(Topics.CMDB_CDC, 't', {}), /closed/);
    });
});
