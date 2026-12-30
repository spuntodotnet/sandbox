/*
 * growfs: a box's filesystems at the size of their disks, with nothing of the image's (BUG-112).
 *
 * An image's system disk is made at 10 GB, then the disk is grown to the box's size: the filesystem on it has to
 * follow, from inside, while it is mounted. The init asks the image's perl, python3 or resize2fs for it; an image that
 * has none (Alpine, distroless) stayed at 10 GB. This asks the kernel itself, EXT4_IOC_RESIZE_FS.
 *
 *   growfs         one pass, then out
 *   growfs watch   one pass, then one each time the kernel says a disk was resized (a uevent: nothing is polled)
 *
 * Only what is mounted, ext4, on a whole virtio disk. Only up: a filesystem at its disk's size, or over it, is left
 * alone, and the kernel refuses to shrink a mounted one anyway. It never writes to a disk itself, repairs nothing.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/netlink.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/file.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#define EXT4_IOC_RESIZE_FS _IOW('f', 16, uint64_t)
#define MIB (1024ULL * 1024)
/* What ext4 leaves of a last group too small to keep. */
#define SLACK (8 * MIB)
#define LOCK "/run/spunto/growfs.lock"

static void say(const char *line) {
  int fd = open("/dev/console", O_WRONLY | O_NOCTTY | O_CLOEXEC);
  if (fd >= 0) {
    dprintf(fd, "[spunto-growfs] %s\n", line);
    close(fd);
  }
  dprintf(1, "[spunto-growfs] %s\n", line);
}

static int slurp(const char *path, char *buf, size_t size) {
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return -1;
  ssize_t n = read(fd, buf, size - 1);
  close(fd);
  if (n < 0) return -1;
  buf[n] = 0;
  return 0;
}

static uint32_t le32(const unsigned char *p) { return p[0] | p[1] << 8 | p[2] << 16 | (uint32_t)p[3] << 24; }

/* Blocks of the ext4 on this device, by its superblock (statfs leaves out ext4's own). 0: not one. */
static uint64_t blocks_of(const char *dev, uint32_t *block) {
  unsigned char sb[1024];
  int fd = open(dev, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return 0;
  ssize_t n = pread(fd, sb, sizeof sb, 1024);
  close(fd);
  if (n != sizeof sb || sb[56] != 0x53 || sb[57] != 0xEF || le32(sb + 24) > 6) return 0;
  *block = 1024u << le32(sb + 24);
  uint64_t blocks = le32(sb + 4);
  if (le32(sb + 96) & 0x80) blocks |= (uint64_t)le32(sb + 336) << 32; /* INCOMPAT_64BIT */
  return blocks;
}

static void grow(const char *at, const char *id) {
  char path[96], text[512], dev[64], line[512];
  unsigned long long sectors;
  uint32_t block = 0;

  snprintf(path, sizeof path, "/sys/dev/block/%s/uevent", id);
  if (slurp(path, text, sizeof text)) return;
  char *name = strstr(text, "DEVNAME=");
  if (!name || strncmp(name + 8, "vd", 2) || !strstr(text, "DEVTYPE=disk")) return;
  name += 8;
  name[strcspn(name, "\n")] = 0;
  snprintf(dev, sizeof dev, "/dev/%.32s", name);
  snprintf(path, sizeof path, "/sys/dev/block/%s/size", id);
  if (slurp(path, text, sizeof text) || sscanf(text, "%llu", &sectors) != 1) return;

  uint64_t have = blocks_of(dev, &block);
  if (!have) return;
  uint64_t size = sectors * 512, want = size / block;
  if (want * block <= have * block + SLACK) return;

  int err = 0, fd = open(at, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  if (fd < 0) err = errno;
  else {
    /* EBUSY: someone else's resize of it is running (the init's, through the image's perl). */
    for (int i = 0; i < 50; i++) {
      err = ioctl(fd, EXT4_IOC_RESIZE_FS, &want) ? errno : 0;
      if (err != EBUSY) break;
      nanosleep(&(struct timespec){0, 200 * 1000 * 1000}, NULL);
    }
    close(fd);
  }
  uint64_t now = blocks_of(dev, &block);
  if (err)
    snprintf(line, sizeof line, "%.200s: could not grow from %llu MiB to %llu MiB, its disk's size: %s", at,
             (unsigned long long)(have * block / MIB), (unsigned long long)(size / MIB), strerror(err));
  else
    snprintf(line, sizeof line, "%.200s: grown from %llu MiB to %llu MiB (its disk: %llu MiB)", at,
             (unsigned long long)(have * block / MIB), (unsigned long long)(now * block / MIB), (unsigned long long)(size / MIB));
  say(line);
}

/* Every filesystem once, where its root is mounted: a bind of a file or a directory of it is not that. */
static void pass(void) {
  char line[4096], seen[64][16], id[16], root[1024], at[1024], type[32];
  int n = 0;
  FILE *f = fopen("/proc/self/mountinfo", "re");
  if (!f) return;
  while (fgets(line, sizeof line, f)) {
    char *sep = strstr(line, " - ");
    if (!sep || sscanf(line, "%*s %*s %15s %1023s %1023s", id, root, at) != 3) continue;
    if (sscanf(sep, " - %31s", type) != 1 || strcmp(type, "ext4") || strcmp(root, "/")) continue;
    int known = 0;
    for (int i = 0; i < n; i++) known |= !strcmp(seen[i], id);
    if (known || n == 64) continue;
    strcpy(seen[n++], id);
    grow(at, id);
  }
  fclose(f);
}

int main(int argc, char **argv) {
  if (argc < 2 || strcmp(argv[1], "watch")) {
    pass();
    return 0;
  }
  /* One a box: the bootstrap that starts again finds this one. */
  int lock = open(LOCK, O_RDWR | O_CREAT | O_CLOEXEC, 0600);
  if (lock < 0 || flock(lock, LOCK_EX | LOCK_NB)) return 0;
  /* Listening before the first pass: a disk resized meanwhile is not missed. */
  int s = socket(AF_NETLINK, SOCK_DGRAM | SOCK_CLOEXEC, NETLINK_KOBJECT_UEVENT);
  struct sockaddr_nl me = {.nl_family = AF_NETLINK, .nl_groups = 1};
  int deaf = s < 0 || bind(s, (struct sockaddr *)&me, sizeof me);
  if (deaf) say("cannot hear of a disk's new size: the next boot will see it");
  pass();
  while (!deaf) {
    char msg[8192];
    ssize_t n = recv(s, msg, sizeof msg, 0);
    if (n < 0 && errno != EINTR && errno != ENOBUFS) return 1;
    if (n < 0) {
      if (errno == ENOBUFS) pass(); /* some were lost */
      continue;
    }
    if (memmem(msg, n, "RESIZE=1", 9)) pass();
  }
  return 0;
}
