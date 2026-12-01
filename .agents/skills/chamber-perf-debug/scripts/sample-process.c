// macOS process counter deltas over the same sampling windows.
#include <errno.h>
#include <inttypes.h>
#include <libproc.h>
#include <limits.h>
#include <mach/mach_time.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/resource.h>
#include <time.h>

struct sample {
    uint64_t uptime;
    uint64_t epoch_ns;
    uint64_t start;
    uint64_t user;
    uint64_t system;
    uint64_t interrupt_wakes;
    uint64_t package_wakes;
    uint64_t footprint;
    uint64_t energy_nj;
    bool has_energy_counter;
};

struct process_sample {
    int pid;
    struct sample previous;
};

static int capture(int pid, struct sample *out) {
    *out = (struct sample){
        .uptime = mach_absolute_time(),
        .epoch_ns = clock_gettime_nsec_np(CLOCK_REALTIME),
    };
#ifdef RUSAGE_INFO_V6
    struct rusage_info_v6 extended;
    if (proc_pid_rusage(pid, RUSAGE_INFO_V6, (rusage_info_t *)&extended) == 0) {
        out->start = extended.ri_proc_start_abstime;
        out->user = extended.ri_user_time;
        out->system = extended.ri_system_time;
        out->interrupt_wakes = extended.ri_interrupt_wkups;
        out->package_wakes = extended.ri_pkg_idle_wkups;
        out->footprint = extended.ri_phys_footprint;
        out->energy_nj = extended.ri_energy_nj;
        out->has_energy_counter = true;
        return 0;
    }
#endif
    struct rusage_info_v0 usage;
    if (proc_pid_rusage(pid, RUSAGE_INFO_V0, (rusage_info_t *)&usage) != 0) {
        fprintf(stderr, "PID %d: ", pid);
        perror("proc_pid_rusage");
        return -1;
    }
    out->start = usage.ri_proc_start_abstime;
    out->user = usage.ri_user_time;
    out->system = usage.ri_system_time;
    out->interrupt_wakes = usage.ri_interrupt_wkups;
    out->package_wakes = usage.ri_pkg_idle_wkups;
    out->footprint = usage.ri_phys_footprint;
    return 0;
}

static int positive_int(const char *text) {
    char *end;
    errno = 0;
    long value = strtol(text, &end, 10);
    return errno == 0 && *end == '\0' && value > 0 && value <= INT_MAX ? (int)value : 0;
}

static int emit_window(int pid, struct sample before, struct sample after, double ns_per_tick) {
    if (before.start != after.start || after.uptime <= before.uptime ||
        after.user < before.user || after.system < before.system ||
        after.interrupt_wakes < before.interrupt_wakes || after.package_wakes < before.package_wakes) {
        fprintf(stderr, "PID %d changed identity or counters during the sample\n", pid);
        return -1;
    }
    double seconds = (after.uptime - before.uptime) * ns_per_tick / 1e9;
    double cpu_seconds = ((after.user - before.user) + (after.system - before.system)) * ns_per_tick / 1e9;
    uint64_t interrupt_wakes = after.interrupt_wakes - before.interrupt_wakes;
    uint64_t package_wakes = after.package_wakes - before.package_wakes;
    printf("%d,%" PRIu64 ",%" PRIu64 ",%.6f,%.6f,%.6f,%" PRIu64 ",%" PRIu64 ",%.3f,",
        pid, before.epoch_ns / 1000000, after.epoch_ns / 1000000, seconds, cpu_seconds,
        100 * cpu_seconds / seconds, interrupt_wakes, package_wakes, after.footprint / 1048576.0);
    if (before.has_energy_counter && after.has_energy_counter &&
        after.energy_nj > 0 && after.energy_nj >= before.energy_nj) {
        printf("%" PRIu64, after.energy_nj - before.energy_nj);
    }
    putchar('\n');
    return 0;
}

int main(int argc, char **argv) {
    int seconds = argc >= 4 ? positive_int(argv[1]) : 0;
    int windows = argc >= 4 ? positive_int(argv[2]) : 0;
    if (seconds == 0 || windows == 0) {
        fprintf(stderr, "usage: %s <seconds-per-window> <window-count> <pid> [pid ...]\n", argv[0]);
        return 2;
    }
    mach_timebase_info_data_t timebase;
    if (mach_timebase_info(&timebase) != KERN_SUCCESS) return 1;
    double ns_per_tick = (double)timebase.numer / timebase.denom;

    int count = argc - 3;
    struct process_sample *processes = calloc(count, sizeof(*processes));
    if (processes == NULL) {
        perror("calloc");
        return 1;
    }
    for (int i = 0; i < count; ++i) {
        int pid = positive_int(argv[i + 3]);
        if (pid == 0) {
            fprintf(stderr, "invalid PID: %s\n", argv[i + 3]);
            return 2;
        }
        processes[i].pid = pid;
        if (capture(pid, &processes[i].previous) != 0) return 1;
    }
    puts("pid,start_epoch_ms,end_epoch_ms,wall_s,cpu_s,cpu_pct,interrupt_wakes,package_wakes,footprint_mib,energy_nj");
    for (int window = 0; window < windows; ++window) {
        struct timespec remaining = { .tv_sec = seconds };
        while (nanosleep(&remaining, &remaining) != 0) {
            if (errno == EINTR) continue;
            perror("nanosleep");
            return 1;
        }
        for (int i = 0; i < count; ++i) {
            struct process_sample *process = &processes[i];
            struct sample current;
            if (capture(process->pid, &current) != 0) return 1;
            if (emit_window(process->pid, process->previous, current, ns_per_tick) != 0) return 1;
            process->previous = current;
        }
        fflush(stdout);
    }
    free(processes);
    return 0;
}
