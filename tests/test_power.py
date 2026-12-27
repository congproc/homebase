import importlib.machinery
import importlib.util
import io
import json
import os
import pathlib
import tempfile
import unittest
from unittest.mock import patch
from types import SimpleNamespace

loader=importlib.machinery.SourceFileLoader('power',str(pathlib.Path(__file__).resolve().parents[1]/'system/homebase-power'))
spec=importlib.util.spec_from_loader(loader.name,loader)
power=importlib.util.module_from_spec(spec)
loader.exec_module(power)

class PowerPolicyTest(unittest.TestCase):
    def config(self):
        return {**power.DEFAULT,'services':{'user:finance.service':True,'user:homebase.service':False}}

    def test_valid_schedule(self):
        self.assertEqual(power.validate(self.config())['sleepTime'],'00:30')

    def test_reject_unsafe_fields(self):
        for field,value in [('sleepTime','01:30\nExecStart=/bin/sh'),('wakeTime','25:00'),('enabled','true'),('services',{'system:../../oops.service':True}),('services',{'user:finance.service':'yes'})]:
            with self.subTest(field=field,value=value),self.assertRaises(ValueError):
                power.validate({**self.config(),field:value})
        with self.assertRaises(ValueError):
            power.validate({**self.config(),'extra':'x'})

    def test_equal_sleep_and_wake_rejected(self):
        with self.assertRaises(ValueError):power.validate({**self.config(),'wakeTime':'00:30'})

    def test_only_selected_running_services_block(self):
        with patch.object(power,'systemctl',return_value=SimpleNamespace(returncode=0,stdout='active\n')) as call:
            blockers=power.service_blockers(self.config())
            self.assertEqual(len(blockers),1)
            self.assertIn('finance.service',blockers[0])
            self.assertEqual(call.call_count,1)

    def test_selected_inactive_service_allows_sleep(self):
        with patch.object(power,'systemctl',return_value=SimpleNamespace(returncode=0,stdout='inactive\n')):
            self.assertEqual(power.service_blockers(self.config()),[])

    def test_unknown_service_state_fails_closed(self):
        with patch.object(power,'systemctl',return_value=SimpleNamespace(returncode=1,stdout='')):
            self.assertIn('Unable to check',power.service_blockers(self.config())[0])

    def test_atomic_config_write(self):
        with tempfile.TemporaryDirectory() as directory:
            path=pathlib.Path(directory)/'power.json'
            power.atomic_write(path,json.dumps(self.config()))
            self.assertEqual(json.loads(path.read_text()),self.config())
            self.assertEqual(path.stat().st_mode&0o777,0o644)
            self.assertEqual(len(list(path.parent.iterdir())),1)

    def test_apply_updates_timer_and_persists_settings(self):
        with tempfile.TemporaryDirectory() as directory:
            config=pathlib.Path(directory)/'power.json'
            dropin=pathlib.Path(directory)/'timer.conf'
            lock=pathlib.Path(directory)/'lock'
            with patch.object(power,'CONFIG',config),patch.object(power,'DROPIN',dropin),patch.object(power,'LOCK',lock),patch.object(power.os,'geteuid',return_value=0),patch.object(power,'systemctl',side_effect=lambda *args: SimpleNamespace(returncode=0,stdout='enabled' if args[1]=='is-enabled' else 'loaded')),patch.object(power,'run') as run:
                wanted={**self.config(),'sleepTime':'01:30'}
                self.assertEqual(power.apply(wanted),wanted)
                self.assertIn('OnCalendar=*-*-* 01:30:00',dropin.read_text())
                self.assertEqual(json.loads(config.read_text()),wanted)
                self.assertTrue(any('restart' in call.args[0] for call in run.call_args_list))

    def test_apply_failure_rolls_back_files(self):
        with tempfile.TemporaryDirectory() as directory:
            config=pathlib.Path(directory)/'power.json'
            dropin=pathlib.Path(directory)/'timer.conf'
            lock=pathlib.Path(directory)/'lock'
            original=json.dumps(self.config())
            config.write_text(original)
            dropin.write_text('original timer')
            def fail_checked(args,check=True):
                if check:raise RuntimeError('systemctl failed')
                return SimpleNamespace(returncode=0,stdout='')
            with patch.object(power,'CONFIG',config),patch.object(power,'DROPIN',dropin),patch.object(power,'LOCK',lock),patch.object(power.os,'geteuid',return_value=0),patch.object(power,'systemctl',return_value=SimpleNamespace(returncode=0,stdout='loaded')),patch.object(power,'run',side_effect=fail_checked):
                with self.assertRaises(RuntimeError):power.apply(self.config())
                self.assertEqual(config.read_text(),original)
                self.assertEqual(dropin.read_text(),'original timer')

    def test_apply_requires_root(self):
        with patch.object(power.os,'geteuid',return_value=1000),self.assertRaises(ValueError):
            power.apply(self.config())

class PowerProfileTest(unittest.TestCase):
    W=1_000_000
    def test_rapl_targets_never_exceed_firmware(self):
        d={'long_term':65*self.W,'short_term':219*self.W}
        self.assertEqual(power.rapl_targets('eco',d),{'long_term':36*self.W,'short_term':65*self.W})
        self.assertEqual(power.rapl_targets('balanced',d),{'long_term':65*self.W,'short_term':130*self.W})
        self.assertEqual(power.rapl_targets('performance',d),d)
        for p in power.PROFILES:
            for k,v in power.rapl_targets(p,d).items():
                self.assertLessEqual(v,d[k])

    def test_rapl_eco_floor(self):
        self.assertEqual(power.rapl_targets('eco',{'long_term':15*self.W})['long_term'],15*self.W)

    def test_gpu_targets(self):
        self.assertEqual([power.gpu_target(p,100,170) for p in power.PROFILES],[100,135,170])

    def test_unknown_profile_rejected_before_privileges(self):
        with self.assertRaises(ValueError):power.set_profile('turbo; rm -rf /')

if __name__=='__main__':unittest.main()

class ServiceControlTest(unittest.TestCase):
    def setUp(self):
        self.dir=tempfile.TemporaryDirectory()
        self.units=pathlib.Path(self.dir.name)
        (self.units/'ollama.service').write_text('[Service]\n')
        (self.units/'linked.service').symlink_to(self.units/'ollama.service')
        self.patch=patch.object(power,'SYSTEM_UNITS',self.units)
        self.patch.start()
    def tearDown(self):
        self.patch.stop();self.dir.cleanup()

    def test_rejects_bad_names_actions_and_symlinks(self):
        for action,unit in [('kill','ollama.service'),('stop','../passwd'),('stop','server-night-sleep.service'),('stop','missing.service'),('stop','linked.service'),('stop','a b.service')]:
            with self.assertRaises(ValueError):
                power.control_service(action,unit)

    def test_runs_systemctl_with_argument_list(self):
        with patch.object(power.os,'geteuid',return_value=0),patch.object(power.subprocess,'run',return_value=SimpleNamespace(returncode=0,stderr='')) as run:
            self.assertEqual(power.control_service('stop','ollama.service'),0)
        self.assertEqual(run.call_args.args[0],['/usr/bin/systemctl','stop','--','ollama.service'])

    def test_requires_root(self):
        with patch.object(power.os,'geteuid',return_value=1000),self.assertRaises(ValueError):
            power.control_service('start','ollama.service')


class ServiceManagementTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = pathlib.Path(tmp.name)
        self.units, self.retired = root/'units', root/'retired'
        self.units.mkdir()
        (self.units/'a.service').write_text('service')
        self.calls, self.failure = [], None
        self.props = {'Type': 'simple', 'TriggeredBy': ''}
        for p in (patch.object(power, 'SYSTEM_UNITS', self.units), patch.object(power, 'RETIRED', self.retired),
                  patch.object(power, 'OWNER_FILE', root/'owner'), patch.object(power.os, 'geteuid', return_value=0),
                  patch.object(power.subprocess, 'run', side_effect=self.systemctl)):
            p.start()
            self.addCleanup(p.stop)

    def systemctl(self, args, **kwargs):
        self.assertEqual(args[0], '/usr/bin/systemctl')
        self.assertFalse(kwargs.get('shell'))
        self.calls.append(args[1:])
        if args[1] == self.failure: return SimpleNamespace(returncode=1, stdout='', stderr='boom')
        out = ''
        if args[1] == 'show':
            self.assertEqual(args[2:], ['-p', args[3], '--value', '--', args[-1]])
            out = self.props[args[3]]
        if args[1] == 'is-enabled': out = 'enabled' if args[-1] == 'job.timer' else 'static'
        return SimpleNamespace(returncode=0, stdout=out + '\n', stderr='')

    def cli(self, verb, arg):
        with patch.object(power.sys, 'argv', ['homebase-power', 'service', verb, arg]), \
             patch.object(power.sys, 'stdout', new_callable=io.StringIO) as out:
            self.assertEqual(power.main(), 0)
            return out.getvalue()

    def timer(self):
        self.props.update(Type='oneshot', TriggeredBy='a.path job.timer')
        (self.units/'job.timer').write_text('timer')

    def retire(self):
        self.cli('retire', 'a.service')
        return next(self.retired.iterdir())

    def test_marker_present(self):
        self.assertIn('SERVICE_MANAGEMENT = 1', pathlib.Path(power.__file__).read_text().splitlines())

    def test_enable_targets_timer_for_oneshot(self):
        self.timer()
        for verb in ('enable', 'disable'):
            self.cli(verb, 'a.service')
            self.assertEqual(self.calls[-1], [verb, '--', 'job.timer'])
        self.props['Type'] = 'simple'
        self.cli('enable', 'a.service')
        self.assertEqual(self.calls[-1], ['enable', '--', 'a.service'])
        self.assertFalse(any('--now' in args for args in self.calls))

    def test_retire_moves_service_timer_and_dropin(self):
        self.timer()
        drop = self.units/'a.service.d'
        drop.mkdir()
        for name in ('x.conf', 'x.conf.bak'): (drop/name).write_bytes(b'\x00\xff')
        folder = self.retire()
        self.assertRegex(folder.name, r'^a\.service-\d{8}T\d{6}$')
        self.assertEqual(self.retired.stat().st_mode & 0o777, 0o700)
        self.assertEqual(list(self.units.iterdir()), [])
        self.assertEqual((folder/'a.service').read_text(), 'service')
        self.assertEqual((folder/'job.timer').read_text(), 'timer')
        manifest = json.loads((folder/'manifest.json').read_text())
        self.assertRegex(manifest['retiredAt'], r'^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d')
        self.assertEqual(manifest, dict(scope='system', unit='a.service', timer='job.timer', dropIn=True,
                                        wasEnabled=True, retiredAt=manifest['retiredAt']))
        for name in ('a.service', 'job.timer'):
            self.assertIn(['disable', '--now', '--', name], self.calls)
        self.assertEqual(self.calls[-2:], [['daemon-reload'], ['reset-failed', '--', 'a.service']])
        self.calls.clear()
        self.cli('restore', folder.name)
        self.assertEqual(self.calls, [['daemon-reload']])
        self.assertFalse(folder.exists())
        self.assertEqual((self.units/'a.service').read_text(), 'service')
        self.assertEqual((self.units/'job.timer').read_text(), 'timer')
        for name in ('x.conf', 'x.conf.bak'): self.assertEqual((drop/name).read_bytes(), b'\x00\xff')

    def test_restore_refuses_collision(self):
        self.timer()
        folder = self.retire()
        for name in ('a.service', 'job.timer'):
            path = self.units/name
            path.write_text('new')
            with self.assertRaisesRegex(ValueError, 'already exists'): self.cli('restore', folder.name)
            self.assertEqual(path.read_text(), 'new')
            self.assertTrue((folder/'a.service').is_file() and (folder/'job.timer').is_file())
            path.unlink()
        (self.units/'a.service').symlink_to('missing')
        with self.assertRaises(ValueError): self.cli('restore', folder.name)

    def test_rejects_bad_retired_ids(self):
        folder = self.retire()
        link = self.retired/'a.service-20000101T000000'
        link.symlink_to(folder)
        for verb in ('restore', 'purge'):
            for arg in ('../x', 'a.service', 'a.service-2026', link.name):
                with self.subTest(verb=verb, arg=arg), self.assertRaises(ValueError): self.cli(verb, arg)
        self.assertTrue((folder/'a.service').is_file())
        self.assertTrue(link.is_symlink())

    def test_refuses_unsafe_units_and_timers(self):
        for name in ('homebase-api.service', 'server-night-sleep.service', 'snap.foo.service', 'a@b.service', '-a.service'):
            (self.units/name).touch()
        (self.units/'link.service').symlink_to('a.service')
        for verb in ('enable', 'disable', 'retire'):
            for name in ('homebase-api.service', 'server-night-sleep.service', 'snap.foo.service', 'a@b.service',
                         '-a.service', 'missing.service', 'link.service', '../a.service'):
                with self.subTest(verb=verb, name=name), self.assertRaises(ValueError): self.cli(verb, name)
        self.assertEqual(self.calls, [])
        self.props.update(Type='oneshot', TriggeredBy='link.timer')
        (self.units/'link.timer').symlink_to('a.service')
        for verb in ('enable', 'disable', 'retire'):
            with self.assertRaises(ValueError): self.cli(verb, 'a.service')
        self.assertTrue(all(c[0] == 'show' for c in self.calls))

    def test_requires_root_for_new_verbs(self):
        with patch.object(power.os, 'geteuid', return_value=1000):
            for verb in ('enable', 'disable', 'retire', 'restore', 'purge', 'retired'):
                arg = '-' if verb == 'retired' else 'a.service-20261221T000000' if verb in ('restore', 'purge') else 'a.service'
                with self.subTest(verb=verb), self.assertRaisesRegex(ValueError, 'administrator'): self.cli(verb, arg)
        self.assertEqual(self.calls, [])
        self.assertFalse(self.retired.exists())

    def test_refuses_hidden_prefixes_from_owner_config(self):
        power.OWNER_FILE.write_text('alice')
        config = SimpleNamespace(returncode=0, stdout='{"hiddenUnits":["a."]}')
        with patch.object(power, 'owner', return_value=('alice', 1000)), \
             patch.dict(os.environ, HOMEBASE_CONFIG='/home/alice/config.json', XDG_CONFIG_HOME='/home/alice'), \
             patch.object(power, 'run', return_value=config) as read:
            with self.assertRaisesRegex(ValueError, 'Invalid service'): self.cli('retire', 'a.service')
        self.assertEqual(read.call_args.args[0][:4], ['/usr/sbin/runuser', '-u', 'alice', '--'])
        self.assertEqual(read.call_args.args[0][-1], '/home/alice/config.json')
        self.assertEqual(self.calls, [])

    def test_refuses_symlink_root_dropin_and_manifest(self):
        self.retired.symlink_to(self.units)
        with self.assertRaises(ValueError): self.retire()
        self.retired.unlink()
        drop = self.units/'a.service.d'
        drop.symlink_to(self.units)
        with self.assertRaises(ValueError): self.retire()
        drop.unlink()
        folder = self.retire()
        path = folder/'manifest.json'
        path.rename(self.units/'saved')
        path.symlink_to(self.units/'saved')
        with self.assertRaises(ValueError): self.cli('purge', folder.name)
        with self.assertRaises(ValueError): self.cli('restore', folder.name)
        self.assertTrue((folder/'a.service').is_file())

    def test_lists_newest_first(self):
        folder = self.retire()
        older = self.retired/'b.service-20000101T000000'
        older.mkdir()
        (older/'b.service').touch()
        data = json.loads((folder/'manifest.json').read_text())
        data.update(unit='b.service', retiredAt='2000-01-01T00:00:00.000Z')
        (older/'manifest.json').write_text(json.dumps(data))
        entries = json.loads(self.cli('retired', '-'))
        self.assertEqual([entry['id'] for entry in entries], [folder.name, older.name])

    def test_list_and_purge_service_only(self):
        self.assertEqual(json.loads(self.cli('retired', '-')), [])
        with self.assertRaises(ValueError): self.cli('retired', 'a.service')
        folder = self.retire()
        (self.retired/'b.service-20000101T000000').mkdir()
        manifest = json.loads((folder/'manifest.json').read_text())
        self.assertFalse(manifest.pop('dropIn'))
        self.assertIsNone(manifest['timer'])
        self.assertFalse(manifest['wasEnabled'])
        self.assertEqual(json.loads(self.cli('retired', '-')), [dict(manifest, id=folder.name)])
        self.cli('purge', folder.name)
        self.assertFalse(folder.exists())
        self.assertEqual(json.loads(self.cli('retired', '-')), [])

    def test_refuses_tampered_manifest(self):
        folder = self.retire()
        path = folder/'manifest.json'
        data = json.loads(path.read_text())
        for changes in (dict(unit='other.service'), dict(timer='../bad.timer'), dict(scope='user')):
            path.write_text(json.dumps({**data, **changes}))
            for verb in ('restore', 'purge'):
                with self.assertRaises(ValueError): self.cli(verb, folder.name)
            self.assertEqual(json.loads(self.cli('retired', '-')), [])

    def test_failed_disable_or_reload_rolls_back(self):
        self.timer()
        for self.failure in ('disable', 'daemon-reload'):
            with self.assertRaisesRegex(ValueError, 'boom'): self.retire()
            self.assertEqual((self.units/'a.service').read_text(), 'service')
            self.assertEqual((self.units/'job.timer').read_text(), 'timer')
            self.assertFalse(self.retired.exists() and list(self.retired.iterdir()))
        self.failure = 'reset-failed'
        folder = self.retire()
        self.failure = 'daemon-reload'
        with self.assertRaisesRegex(ValueError, 'boom'): self.cli('restore', folder.name)
        self.assertEqual(list(self.units.iterdir()), [])
        self.assertEqual((folder/'a.service').read_text(), 'service')
        self.assertEqual((folder/'job.timer').read_text(), 'timer')

    def test_partial_move_rolls_back(self):
        self.timer()
        rename = pathlib.Path.rename
        def fail_timer(path, target):
            if path.name == 'job.timer': raise OSError('move failed')
            return rename(path, target)
        with patch.object(pathlib.Path, 'rename', fail_timer), self.assertRaisesRegex(OSError, 'move failed'):
            self.retire()
        self.assertEqual((self.units/'a.service').read_text(), 'service')
        self.assertEqual((self.units/'job.timer').read_text(), 'timer')
        self.assertEqual(list(self.retired.iterdir()), [])


class LockAndNameHardeningTest(unittest.TestCase):
    def test_lock_refuses_symlink_and_shared_modes(self):
        with tempfile.TemporaryDirectory() as directory:
            lock=pathlib.Path(directory)/'lock'
            target=pathlib.Path(directory)/'target'; target.write_text('')
            lock.symlink_to(target)
            with patch.object(power,'LOCK',lock),self.assertRaises(OSError):
                power.acquire_lock(timeout=0.1)
            lock.unlink(); lock.write_text(''); lock.chmod(0o644)
            with patch.object(power,'LOCK',lock),self.assertRaises(ValueError):
                power.acquire_lock(timeout=0.1)

    def test_lock_contention_times_out_instead_of_hanging(self):
        import fcntl
        with tempfile.TemporaryDirectory() as directory:
            lock=pathlib.Path(directory)/'lock'
            with patch.object(power,'LOCK',lock):
                held=power.acquire_lock(timeout=0.1)
                try:
                    other=os.open(lock,os.O_RDONLY);fcntl.flock(other,fcntl.LOCK_UN);os.close(other)
                    with self.assertRaises(ValueError):
                        # a second, independent open must not get the lock while it is held
                        power.acquire_lock(timeout=0.3)
                finally:
                    held.close()

    def test_unit_names_cannot_start_with_option_dash(self):
        for key in ('system:-Hroot@x.service','user:-x.service','system:a@b.service'):
            config={'enabled':True,'sleepTime':'00:30','wakeTime':'05:00','blockSsh':True,'blockTmux':True,'services':{key:True}}
            with self.assertRaises(ValueError):
                power.validate(config)
        with self.assertRaises(ValueError):
            power.control_service('stop','-Hx.service')
        with self.assertRaises(ValueError):
            power.control_service('stop','snap.thing.service')

    def test_smart_rejects_unknown_or_unsafe_disk_names(self):
        for name in ('-a', 'sda1', '../sda', 'sda;id', 'nvme0', 'dm-0', 'loop0', ''):
            with self.subTest(name=name), self.assertRaises(ValueError):
                power.smart(name)

    def test_smart_summary_keeps_only_known_fields(self):
        data={'smart_status':{'passed':True},'temperature':{'current':41},'power_on_time':{'hours':1234},'serial_number':'hidden',
              'nvme_smart_health_information_log':{'percentage_used':2,'media_errors':0,'unrelated':1},
              'ata_smart_attributes':{'table':[{'id':5,'name':'Reallocated_Sector_Ct','value':100,'worst':100,'thresh':10,'raw':{'value':0},'when_failed':''},{'id':1,'name':'Raw_Read_Error_Rate','raw':{'value':9}}]}}
        out=power.smart_summary(data)
        self.assertEqual(out['passed'],True)
        self.assertEqual(out['powerOnHours'],1234)
        self.assertEqual(out['nvme'],{'percentage_used':2,'media_errors':0})
        self.assertEqual([a['id'] for a in out['ata']],[5])
        self.assertIsNone(out['ata'][0]['failing'])
        self.assertNotIn('serial_number',json.dumps(out))

    def test_smart_standby_and_missing_tool(self):
        with patch.object(power.pathlib.Path,'is_dir',return_value=True):
            with patch.object(power,'SMARTCTL',('/nonexistent/smartctl',)):
                self.assertEqual(power.smart('sda'),{'error':'not-installed'})
            with patch.object(power,'SMARTCTL',(__file__,)),patch.object(power.os,'geteuid',return_value=0),\
                 patch.object(power.subprocess,'run',return_value=SimpleNamespace(returncode=power.STANDBY,stdout='')) as run:
                self.assertEqual(power.smart('nvme0n1'),{'standby':True})
                self.assertEqual(run.call_args[0][0][-1],'/dev/nvme0n1')

class DesktopTest(unittest.TestCase):
    loaded = SimpleNamespace(returncode=0, stdout='loaded\n')

    def test_rejects_unknown_actions_and_non_root(self):
        for action in ('', 'restart', 'on;reboot', 'ON'):
            with self.subTest(action=action), self.assertRaises(ValueError):
                power.desktop(action)
        with patch.object(power.os, 'geteuid', return_value=1000), self.assertRaises(ValueError):
            power.desktop('off')

    def test_refuses_without_display_manager(self):
        with patch.object(power.os, 'geteuid', return_value=0), \
             patch.object(power, 'systemctl', return_value=SimpleNamespace(returncode=0, stdout='not-found\n')), \
             patch.object(power.subprocess, 'run') as run, self.assertRaises(ValueError):
            power.desktop('off')
        run.assert_not_called()

    def test_off_sets_text_boot_then_stops_display_manager(self):
        with patch.object(power.os, 'geteuid', return_value=0), patch.object(power, 'systemctl', return_value=self.loaded), \
             patch.object(power.subprocess, 'run', return_value=SimpleNamespace(returncode=0, stderr='')) as run:
            self.assertEqual(power.desktop('off'), 0)
        self.assertEqual([c[0][0] for c in run.call_args_list],
                         [['/usr/bin/systemctl', 'set-default', 'multi-user.target'], ['/usr/bin/systemctl', 'stop', 'display-manager.service']])

    def test_on_sets_graphical_boot_then_starts_it(self):
        with patch.object(power.os, 'geteuid', return_value=0), patch.object(power, 'systemctl', return_value=self.loaded), \
             patch.object(power.subprocess, 'run', return_value=SimpleNamespace(returncode=0, stderr='')) as run:
            power.desktop('on')
        self.assertEqual([c[0][0] for c in run.call_args_list],
                         [['/usr/bin/systemctl', 'set-default', 'graphical.target'], ['/usr/bin/systemctl', 'start', 'graphical.target']])

    def test_failure_is_reported(self):
        with patch.object(power.os, 'geteuid', return_value=0), patch.object(power, 'systemctl', return_value=self.loaded), \
             patch.object(power.subprocess, 'run', return_value=SimpleNamespace(returncode=1, stderr='Job failed')), \
             self.assertRaisesRegex(ValueError, 'Job failed'):
            power.desktop('on')


class MachineTest(unittest.TestCase):
    ok = SimpleNamespace(returncode=0, stderr='')

    def call(self, action, stdin=b'secret', checked=True, euid=0):
        with patch.object(power.os, 'geteuid', return_value=euid), \
             patch.object(power.sys, 'stdin', SimpleNamespace(buffer=SimpleNamespace(read=lambda n: stdin[:n]))), \
             patch.object(power, 'owner_password_ok', return_value=checked) as check, \
             patch.object(power.time, 'sleep'), \
             patch.object(power.subprocess, 'run', return_value=self.ok) as run:
            return power.machine(action), check, run

    def test_rejects_unknown_actions_and_non_root(self):
        for action in ('', 'halt', 'reboot;id', 'REBOOT'):
            with self.subTest(action=action), self.assertRaises(ValueError):
                self.call(action)
        with self.assertRaises(ValueError):
            self.call('reboot', euid=1000)

    def test_wrong_or_missing_password_never_shuts_down(self):
        for stdin, checked in ((b'nope', False), (b'', True), (b'a\0b', True), (b'x' * 600, True)):
            with self.subTest(stdin=stdin[:8]):
                with patch.object(power.subprocess, 'run') as run, patch.object(power.time, 'sleep'), \
                     patch.object(power.os, 'geteuid', return_value=0), \
                     patch.object(power.sys, 'stdin', SimpleNamespace(buffer=SimpleNamespace(read=lambda n, s=stdin: s[:n]))), \
                     patch.object(power, 'owner_password_ok', return_value=checked), \
                     self.assertRaisesRegex(ValueError, 'Incorrect password'):
                    power.machine('reboot')
                run.assert_not_called()

    def test_correct_password_schedules_the_action(self):
        for action in ('reboot', 'poweroff'):
            with self.subTest(action=action):
                code, check, run = self.call(action)
                self.assertEqual(code, 0)
                check.assert_called_once_with('secret')
                args = run.call_args[0][0]
                self.assertEqual(args[0], '/usr/bin/systemd-run')
                self.assertEqual(args[-2:], ['/usr/bin/systemctl', action])

    def test_next_wake_at_handles_before_after_and_near_wake_time(self):
        tz = power.datetime.timezone(power.datetime.timedelta(hours=7))
        # Past scheduled sleep (00:30), before wake (05:00): wakes today at 05:00.
        after_sleep = power.datetime.datetime(2026, 12, 27, 1, 45, 0, tzinfo=tz)
        self.assertEqual(power.next_wake_at('05:00', after_sleep), power.datetime.datetime(2026, 12, 27, 5, 0, 0, tzinfo=tz))
        # Prior to scheduled sleep (22:30): wakes tomorrow at 05:00.
        before_sleep = power.datetime.datetime(2026, 12, 27, 22, 30, 0, tzinfo=tz)
        self.assertEqual(power.next_wake_at('05:00', before_sleep), power.datetime.datetime(2026, 12, 28, 5, 0, 0, tzinfo=tz))
        # Within 60s of wake time: advances to tomorrow to avoid missing RTC alarm during suspend.
        near_wake = power.datetime.datetime(2026, 12, 27, 4, 59, 30, tzinfo=tz)
        self.assertEqual(power.next_wake_at('05:00', near_wake), power.datetime.datetime(2026, 12, 28, 5, 0, 0, tzinfo=tz))

    def test_sleep_schedules_manual_night_sleep_and_prints_wake_json(self):
        with tempfile.TemporaryDirectory() as directory:
            script = pathlib.Path(directory) / 'server-night-sleep'
            script.write_text('#!/bin/sh\n')
            script.chmod(0o755)
            with patch.object(power, 'NIGHT_SLEEP', script), \
                 patch.object(power, 'RTCWAKE', (str(script),)), \
                 patch.object(power, 'read_config', return_value={**power.DEFAULT, 'wakeTime': '05:30'}), \
                 patch.object(power.sys, 'stdout', new_callable=io.StringIO) as out:
                code, check, run = self.call('sleep')
            self.assertEqual(code, 0)
            check.assert_called_once_with('secret')
            args = run.call_args[0][0]
            self.assertEqual(args[0], '/usr/bin/systemd-run')
            self.assertEqual(args[-2:], [str(script), '--now'])
            payload = json.loads(out.getvalue())
            self.assertEqual(payload['wakeTime'], '05:30')
            self.assertIn('05:30:00', payload['wakeAt'])

    def test_sleep_rejects_missing_controller_symlink_or_missing_rtcwake(self):
        with tempfile.TemporaryDirectory() as directory:
            missing = pathlib.Path(directory) / 'missing'
            script = pathlib.Path(directory) / 'server-night-sleep'
            script.write_text('#!/bin/sh\n')
            script.chmod(0o755)
            link = pathlib.Path(directory) / 'link'
            link.symlink_to(script)
            with patch.object(power, 'read_config', return_value=power.DEFAULT):
                with patch.object(power, 'NIGHT_SLEEP', missing), self.assertRaisesRegex(ValueError, 'Sleep controller'):
                    self.call('sleep')
                with patch.object(power, 'NIGHT_SLEEP', link), self.assertRaisesRegex(ValueError, 'Sleep controller'):
                    self.call('sleep')
                with patch.object(power, 'NIGHT_SLEEP', script), patch.object(power, 'RTCWAKE', ('/nonexistent/rtcwake',)), \
                     self.assertRaisesRegex(ValueError, 'RTC wake'):
                    self.call('sleep')

    def test_password_goes_to_unix_chkpwd_on_stdin_for_the_owner(self):
        with patch.object(power, 'owner', return_value=('alice', 1000)), \
             patch.object(power.os.path, 'isfile', return_value=True), \
             patch.object(power.subprocess, 'run', return_value=SimpleNamespace(returncode=7)) as run:
            self.assertFalse(power.owner_password_ok('pw'))
        self.assertEqual(run.call_args[0][0][1:], ['alice', 'nonull'])
        self.assertEqual(run.call_args[1]['input'], b'pw\0')


class SudoersTest(unittest.TestCase):
    def test_desktop_rule_allows_only_on_and_off(self):
        loader = importlib.machinery.SourceFileLoader('installer', str(pathlib.Path(__file__).resolve().parents[1] / 'system/install-power.py'))
        spec = importlib.util.spec_from_loader(loader.name, loader)
        installer = importlib.util.module_from_spec(spec)
        loader.exec_module(installer)
        rules = [l for l in installer.sudoers_for('alice').splitlines() if 'desktop' in l and not l.startswith('#')]
        self.assertEqual(rules, ['alice ALL=(root) NOPASSWD: /usr/local/sbin/homebase-power desktop on',
                                 'alice ALL=(root) NOPASSWD: /usr/local/sbin/homebase-power desktop off'])

    def test_machine_rule_allows_only_reboot_poweroff_and_sleep(self):
        loader = importlib.machinery.SourceFileLoader('installer', str(pathlib.Path(__file__).resolve().parents[1] / 'system/install-power.py'))
        spec = importlib.util.spec_from_loader(loader.name, loader)
        installer = importlib.util.module_from_spec(spec)
        loader.exec_module(installer)
        rules = [l for l in installer.sudoers_for('alice').splitlines() if 'machine' in l and not l.startswith('#')]
        self.assertEqual(rules, ['alice ALL=(root) NOPASSWD: /usr/local/sbin/homebase-power machine reboot',
                                 'alice ALL=(root) NOPASSWD: /usr/local/sbin/homebase-power machine poweroff',
                                 'alice ALL=(root) NOPASSWD: /usr/local/sbin/homebase-power machine sleep'])


class CleanupTest(unittest.TestCase):
    LISTING = ('Name    Version   Rev    Tracking       Publisher   Notes\n'
               'core24  20240920  609    latest/stable  canonical✓  base,disabled\n'
               'core24  20241001  716    latest/stable  canonical✓  base\n'
               'firefox 131.0     4793   latest/stable  mozilla✓    disabled\n'
               'evil;rm 1         1      latest/stable  x           disabled\n'
               'local   1.0       x1     -              -           disabled\n')

    def test_disabled_snaps_only_valid_names(self):
        self.assertEqual(power.disabled_snaps(self.LISTING), [('core24', '609'), ('firefox', '4793'), ('local', 'x1')])

    def test_rejects_unknown_kinds_and_sizes_before_privileges(self):
        for args in (('rm', None), ('apt', 'x'), ('journal', None), ('journal', '10G'), ('journal', '../x'), ('snaps', '1')):
            with self.assertRaisesRegex(ValueError, 'Unsupported'):
                power.cleanup(*args)

    def test_requires_root(self):
        with patch.object(power.os, 'geteuid', return_value=1000), self.assertRaisesRegex(ValueError, 'administrator'):
            power.cleanup('apt')

    def test_runs_fixed_commands_without_shell(self):
        calls = []
        def fake(args, **kw):
            calls.append(args)
            return SimpleNamespace(returncode=0, stdout=self.LISTING if args[1:3] == ['list', '--all'] else '', stderr='Vacuuming done, freed 1.2G of archived journals')
        with patch.object(power.os, 'geteuid', return_value=0), patch.object(power.subprocess, 'run', side_effect=fake):
            self.assertEqual(power.cleanup('apt')['done'], ['apt-get clean'])
            self.assertIn('freed 1.2G', power.cleanup('journal', '500M')['done'][0])
            power.cleanup('snaps')
        self.assertIn(['/usr/bin/apt-get', 'clean'], calls)
        self.assertIn(['/usr/bin/journalctl', '--vacuum-size=500M'], calls)
        self.assertIn(['/usr/bin/snap', 'remove', 'firefox', '--revision', '4793'], calls)
        self.assertFalse(any('evil;rm' in a for c in calls for a in c))
