// Real input for the native Linux benchmark: two kernel uinput devices (a keyboard and an absolute
// pointer), driven by commands on stdin. Events go through the kernel, libinput and the compositor exactly
// like a physical keyboard, on Wayland and X11 alike. Needs root (or write access to /dev/uinput).
//
// Commands (one per line):          Reply:
//   click <fx> <fy>                 "ok <ms>"   left click at a fraction (0..1) of the whole desktop
//   key <a-z>                       "t <ms>"    press+release; <ms> is the wall clock right after the press
//   quit
// Prints "ready" once both devices exist and the compositor has had time to pick them up.
#include <fcntl.h>
#include <linux/uinput.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <time.h>
#include <unistd.h>

static long long now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_REALTIME, &ts);
  return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static void emit(int fd, int type, int code, int value) {
  struct input_event ev;
  memset(&ev, 0, sizeof ev);
  ev.type = type;
  ev.code = code;
  ev.value = value;
  if (write(fd, &ev, sizeof ev) != sizeof ev) { perror("write"); exit(1); }
}

static int open_device(const char *name, int pointer) {
  int fd = open("/dev/uinput", O_WRONLY | O_NONBLOCK);
  if (fd < 0) { perror("/dev/uinput"); exit(1); }
  if (pointer) {
    ioctl(fd, UI_SET_EVBIT, EV_KEY);
    ioctl(fd, UI_SET_KEYBIT, BTN_LEFT);
    ioctl(fd, UI_SET_EVBIT, EV_ABS);
    ioctl(fd, UI_SET_ABSBIT, ABS_X);
    ioctl(fd, UI_SET_ABSBIT, ABS_Y);
    struct uinput_abs_setup abs;
    memset(&abs, 0, sizeof abs);
    abs.absinfo.maximum = 65535;
    abs.code = ABS_X; ioctl(fd, UI_ABS_SETUP, &abs);
    abs.code = ABS_Y; ioctl(fd, UI_ABS_SETUP, &abs);
  } else {
    ioctl(fd, UI_SET_EVBIT, EV_KEY);
    for (int k = KEY_ESC; k <= KEY_MICMUTE; k++) ioctl(fd, UI_SET_KEYBIT, k);
  }
  struct uinput_setup setup;
  memset(&setup, 0, sizeof setup);
  setup.id.bustype = BUS_VIRTUAL;
  setup.id.vendor = 0x1209;
  setup.id.product = pointer ? 0x0002 : 0x0001;
  snprintf(setup.name, sizeof setup.name, "%s", name);
  if (ioctl(fd, UI_DEV_SETUP, &setup) < 0 || ioctl(fd, UI_DEV_CREATE) < 0) { perror("uinput setup"); exit(1); }
  return fd;
}

static const int letters[26] = {KEY_A, KEY_B, KEY_C, KEY_D, KEY_E, KEY_F, KEY_G, KEY_H, KEY_I, KEY_J, KEY_K, KEY_L, KEY_M,
                                KEY_N, KEY_O, KEY_P, KEY_Q, KEY_R, KEY_S, KEY_T, KEY_U, KEY_V, KEY_W, KEY_X, KEY_Y, KEY_Z};

int main(void) {
  setvbuf(stdout, NULL, _IOLBF, 0);
  int kbd = open_device("Bridge bench keyboard", 0);
  int ptr = open_device("Bridge bench pointer", 1);
  sleep(1); // let udev, libinput and the compositor add the devices
  printf("ready\n");
  char line[128];
  while (fgets(line, sizeof line, stdin)) {
    double fx, fy;
    char c;
    if (sscanf(line, "click %lf %lf", &fx, &fy) == 2) {
      emit(ptr, EV_ABS, ABS_X, (int)(fx * 65535));
      emit(ptr, EV_ABS, ABS_Y, (int)(fy * 65535));
      emit(ptr, EV_SYN, SYN_REPORT, 0);
      usleep(30000);
      emit(ptr, EV_KEY, BTN_LEFT, 1);
      emit(ptr, EV_SYN, SYN_REPORT, 0);
      usleep(30000);
      emit(ptr, EV_KEY, BTN_LEFT, 0);
      emit(ptr, EV_SYN, SYN_REPORT, 0);
      printf("ok %lld\n", now_ms());
    } else if (sscanf(line, "key %c", &c) == 1 && c >= 'a' && c <= 'z') {
      emit(kbd, EV_KEY, letters[c - 'a'], 1);
      emit(kbd, EV_SYN, SYN_REPORT, 0);
      long long t = now_ms();
      usleep(20000);
      emit(kbd, EV_KEY, letters[c - 'a'], 0);
      emit(kbd, EV_SYN, SYN_REPORT, 0);
      printf("t %lld\n", t);
    } else if (strncmp(line, "quit", 4) == 0) {
      break;
    } else {
      printf("error unknown command\n");
    }
  }
  ioctl(kbd, UI_DEV_DESTROY);
  ioctl(ptr, UI_DEV_DESTROY);
  return 0;
}
