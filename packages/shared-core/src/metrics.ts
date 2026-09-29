/**
 * Minimal Prometheus instrumentation (text exposition format 0.0.4), dependency-free.
 *
 * Every service exposes `GET /metrics`; the registry is process-wide so that
 * the HTTP layer, the FinOps ledger, the workflow runtime and the kill switch
 * all report into the same page. Labels are validated to keep cardinality sane:
 * only known label names are accepted, values are stringified as given.
 */
export type Labels = Record<string, string | number | boolean>;

const NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;

function escapeLabel(value: string): string {
    return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

function serialiseLabels(labelNames: string[], labels: Labels): string {
    return labelNames.map((name) => `${name}="${escapeLabel(String(labels[name] ?? ''))}"`).join(',');
}

function formatNumber(value: number): string {
    if (value === Number.POSITIVE_INFINITY) return '+Inf';
    if (Number.isInteger(value)) return String(value);
    return String(value);
}

abstract class Metric {
    constructor(
        readonly name: string,
        readonly help: string,
        readonly labelNames: string[]
    ) {
        if (!NAME.test(name)) throw new Error(`Invalid metric name '${name}'`);
        for (const label of labelNames) if (!NAME.test(label)) throw new Error(`Invalid label name '${label}'`);
    }

    protected key(labels: Labels): string {
        return serialiseLabels(this.labelNames, labels);
    }

    abstract render(): string;
}

export class Counter extends Metric {
    private readonly values = new Map<string, number>();

    inc(labels: Labels = {}, value = 1): void {
        if (value < 0) throw new Error('Counters only go up');
        const key = this.key(labels);
        this.values.set(key, (this.values.get(key) ?? 0) + value);
    }

    get(labels: Labels = {}): number {
        return this.values.get(this.key(labels)) ?? 0;
    }

    render(): string {
        const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
        for (const [labels, value] of this.values) lines.push(`${this.name}${labels ? `{${labels}}` : ''} ${formatNumber(value)}`);
        return lines.join('\n');
    }
}

export class Gauge extends Metric {
    private readonly values = new Map<string, number>();

    set(labels: Labels = {}, value: number): void {
        this.values.set(this.key(labels), value);
    }

    get(labels: Labels = {}): number {
        return this.values.get(this.key(labels)) ?? 0;
    }

    render(): string {
        const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} gauge`];
        for (const [labels, value] of this.values) lines.push(`${this.name}${labels ? `{${labels}}` : ''} ${formatNumber(value)}`);
        return lines.join('\n');
    }
}

interface HistogramSeries {
    buckets: number[];
    sum: number;
    count: number;
}

export const DEFAULT_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];

export class Histogram extends Metric {
    private readonly series = new Map<string, HistogramSeries>();

    constructor(
        name: string,
        help: string,
        labelNames: string[],
        private readonly bounds: number[] = DEFAULT_BUCKETS
    ) {
        super(name, help, labelNames);
    }

    observe(labels: Labels = {}, value: number): void {
        const key = this.key(labels);
        let entry = this.series.get(key);
        if (!entry) {
            entry = { buckets: new Array<number>(this.bounds.length).fill(0), sum: 0, count: 0 };
            this.series.set(key, entry);
        }
        for (let index = 0; index < this.bounds.length; index += 1) if (value <= this.bounds[index]) entry.buckets[index] += 1;
        entry.sum += value;
        entry.count += 1;
    }

    render(): string {
        const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
        for (const [labels, entry] of this.series) {
            const prefix = labels ? `${labels},` : '';
            this.bounds.forEach((bound, index) => lines.push(`${this.name}_bucket{${prefix}le="${formatNumber(bound)}"} ${entry.buckets[index]}`));
            lines.push(`${this.name}_bucket{${prefix}le="+Inf"} ${entry.count}`);
            lines.push(`${this.name}_sum${labels ? `{${labels}}` : ''} ${formatNumber(entry.sum)}`);
            lines.push(`${this.name}_count${labels ? `{${labels}}` : ''} ${entry.count}`);
        }
        return lines.join('\n');
    }
}

export class MetricsRegistry {
    private readonly metrics = new Map<string, Metric>();
    private readonly collectors: Array<() => void> = [];

    counter(name: string, help: string, labelNames: string[] = []): Counter {
        return this.register(name, () => new Counter(name, help, labelNames)) as Counter;
    }

    gauge(name: string, help: string, labelNames: string[] = []): Gauge {
        return this.register(name, () => new Gauge(name, help, labelNames)) as Gauge;
    }

    histogram(name: string, help: string, labelNames: string[] = [], buckets?: number[]): Histogram {
        return this.register(name, () => new Histogram(name, help, labelNames, buckets)) as Histogram;
    }

    /** Runs before every render, for gauges derived from live state (queue depths, workflow counts). */
    onCollect(collector: () => void): () => void {
        this.collectors.push(collector);
        return () => {
            const index = this.collectors.indexOf(collector);
            if (index >= 0) this.collectors.splice(index, 1);
        };
    }

    render(): string {
        for (const collector of this.collectors) {
            try {
                collector();
            } catch {
                // a failing collector must never break scraping
            }
        }
        return Array.from(this.metrics.values())
            .map((metric) => metric.render())
            .join('\n')
            .concat('\n');
    }

    reset(): void {
        this.metrics.clear();
        this.collectors.length = 0;
    }

    private register(name: string, create: () => Metric): Metric {
        const existing = this.metrics.get(name);
        if (existing) return existing;
        const metric = create();
        this.metrics.set(name, metric);
        return metric;
    }
}

/** Process-wide registry used by every built-in instrumentation point. */
export const metrics = new MetricsRegistry();

export const METRICS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';
