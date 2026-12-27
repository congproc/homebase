#!/usr/bin/python3 -I
"""Install, check, or remove Homebase's optional root integration (nightly sleep, service/desktop/machine control, SMART, power profiles, disk cleanup)."""
import argparse, datetime, hashlib, json, os, pathlib, pwd, re, shutil, subprocess, sys, tempfile

HERE = pathlib.Path(__file__).resolve().parent
SBIN, UNITS, ETC = pathlib.Path('/usr/local/sbin'), pathlib.Path('/etc/systemd/system'), pathlib.Path('/etc/homebase')
SUDOERS, BACKUPS = pathlib.Path('/etc/sudoers.d/homebase-power'), pathlib.Path('/var/backups/homebase-power')
FILES = [('homebase-power', SBIN / 'homebase-power', 0o755), ('server-smart-sleep', SBIN / 'server-smart-sleep', 0o755),
         ('server-night-sleep', SBIN / 'server-night-sleep', 0o755), ('server-night-sleep.service', UNITS / 'server-night-sleep.service', 0o644),
         ('server-night-sleep.timer', UNITS / 'server-night-sleep.timer', 0o644)]
DISABLED = {'enabled': False, 'sleepTime': '00:30', 'wakeTime': '05:00', 'blockSsh': True, 'blockTmux': True, 'services': {}}
USERNAME = re.compile(r'[a-z_][a-z0-9_-]{0,31}\Z')
RULES = ('apply', 'service *', 'smart *', 'desktop on', 'desktop off', 'machine reboot', 'machine poweroff', 'machine sleep',
         'profile eco', 'profile balanced', 'profile performance', 'cleanup apt', 'cleanup snaps',
         'cleanup journal 200M', 'cleanup journal 500M', 'cleanup journal 1G')


def sudoers_for(user):
    hdr = '# Installed by Homebase. Validated root operations via fixed-purpose helper; no shell.\n'
    return hdr + ''.join(f'{user} ALL=(root) NOPASSWD: /usr/local/sbin/homebase-power {r}\n' for r in RULES)


def run(*args, **kw):
    return subprocess.run(list(args), text=True, check=True, **kw)


def visudo_check(text, directory):
    fd, name = tempfile.mkstemp(prefix='.homebase-power.', dir=directory)
    with os.fdopen(fd, 'w') as f:
        f.write(text)
    os.chmod(name, 0o440)
    try:
        run('/usr/sbin/visudo', '-cqf', name, stdout=subprocess.DEVNULL)
    except Exception:
        os.unlink(name); raise
    return name


def preflight(user):
    problems = [f'missing {t}' for t in ('/usr/bin/systemctl', '/usr/sbin/visudo', '/usr/sbin/runuser') if not os.path.exists(t)]
    if not shutil.which('rtcwake'):
        problems.append('rtcwake not found (package util-linux); nightly wake would not be armed')
    for name in ('server-smart-sleep', 'server-night-sleep'):
        run('/usr/bin/bash', '-n', str(HERE / name))
    subprocess.run([sys.executable, '-I', '-c', 'import ast,sys;ast.parse(open(sys.argv[1]).read())', str(HERE / 'homebase-power')], check=True)
    if not USERNAME.fullmatch(user):
        problems.append(f'invalid account name {user!r}')
    else:
        try:
            if pwd.getpwnam(user).pw_uid == 0: problems.append('the Homebase account must not be root')
        except KeyError:
            problems.append(f'no such account {user!r}')
    return problems


def install(user):
    backup = BACKUPS / datetime.datetime.now().strftime('%Y%m%d-%H%M%S')
    backup.mkdir(parents=True, mode=0o700)
    for p in [dst for _, dst, _ in FILES] + [SUDOERS, ETC / 'owner', ETC / 'power.json']:
        if p.exists(): shutil.copy2(p, backup / p.name)
    staged = visudo_check(sudoers_for(user), SUDOERS.parent)
    ETC.mkdir(mode=0o755, exist_ok=True)
    owner = ETC / 'owner'; owner.write_text(user + '\n'); owner.chmod(0o644)
    for src, dst, mode in FILES:
        data = (HERE / src).read_bytes()
        tmp = dst.with_name('.' + dst.name + '.homebase-new')
        tmp.write_bytes(data); os.chown(tmp, 0, 0); tmp.chmod(mode); os.replace(tmp, dst)
        if hashlib.sha256(dst.read_bytes()).digest() != hashlib.sha256(data).digest():
            raise SystemExit(f'Verification failed for {dst}')
    cfg = ETC / 'power.json'
    if not cfg.exists(): cfg.write_text(json.dumps(DISABLED, indent=2) + '\n'); cfg.chmod(0o644)
    run('/usr/bin/systemctl', 'daemon-reload')
    run(str(SBIN / 'homebase-power'), 'apply', input=cfg.read_text(), stdout=subprocess.DEVNULL)
    os.replace(staged, SUDOERS)
    print(f'Homebase root integration installed for {user}.\nPrevious files backed up to {backup}.')
    print('Nightly sleep is ' + ('ENABLED' if json.loads(cfg.read_text())['enabled'] else 'disabled') + ' — change it in Homebase → Sleep & power.')


def uninstall():
    if (UNITS / 'server-night-sleep.timer').exists():
        subprocess.run(['/usr/bin/systemctl', 'disable', '--now', 'server-night-sleep.timer'], check=False)
    targets = [SUDOERS, *[dst for _, dst, _ in FILES], UNITS / 'server-night-sleep.timer.d' / 'homebase.conf', ETC / 'owner', ETC / 'power.json']
    removed = [str(p) for p in targets if p.exists() and (p.unlink() or True)]
    for d in (UNITS / 'server-night-sleep.timer.d', ETC):
        if d.exists() and not any(d.iterdir()): d.rmdir()
    subprocess.run(['/usr/bin/systemctl', 'daemon-reload'], check=False)
    print('Removed:\n  ' + '\n  '.join(removed) if removed else 'Nothing to remove.')
    print('Sleep targets were left as they are. Backups remain in', BACKUPS)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--user', default=os.environ.get('SUDO_USER'), help='account that runs Homebase')
    ap.add_argument('--check', action='store_true', help='validate only; change nothing')
    ap.add_argument('--uninstall', action='store_true', help='remove the root integration')
    args = ap.parse_args()
    if args.uninstall:
        if os.geteuid() != 0: sys.exit('Run with sudo.')
        return uninstall()
    if not args.user: sys.exit('Pass --user <account> (the account that runs Homebase).')
    problems = preflight(args.user)
    fatal = [p for p in problems if not p.startswith('rtcwake')]
    for p in problems: print(('ERROR: ' if p in fatal else 'warning: ') + p, file=sys.stderr)
    if fatal: sys.exit(1)
    if args.check: print(f'Check passed for {args.user}: scripts parse, helper compiles. No files changed.'); return
    if os.geteuid() != 0: sys.exit('Run with sudo: sudo python3 ' + str(pathlib.Path(__file__).resolve()) + f' --user {args.user}')
    install(args.user)


if __name__ == '__main__':
    main()
