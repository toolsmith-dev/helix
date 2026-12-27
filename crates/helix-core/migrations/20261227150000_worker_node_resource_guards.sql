ALTER TABLE worker_nodes ADD COLUMN max_concurrent_workstreams INTEGER;
ALTER TABLE worker_nodes ADD COLUMN resource_guard_max_ram_percent INTEGER;
ALTER TABLE worker_nodes ADD COLUMN resource_guard_max_cpu_percent INTEGER;
ALTER TABLE worker_nodes ADD COLUMN resource_guard_min_free_disk_gb INTEGER;
