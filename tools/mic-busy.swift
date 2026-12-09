// Prints "1" when any process is using the default input device, "0" when not.
// Emits the current state at start and then one line per change.
import CoreAudio
import Foundation

func defaultInputDevice() -> AudioObjectID {
    var id = AudioObjectID(kAudioObjectUnknown)
    var size = UInt32(MemoryLayout<AudioObjectID>.size)
    var addr = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDefaultInputDevice,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain)
    AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &id)
    return id
}

func isRunning(_ dev: AudioObjectID) -> Bool {
    var running: UInt32 = 0
    var size = UInt32(MemoryLayout<UInt32>.size)
    var addr = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyDeviceIsRunningSomewhere,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain)
    let err = AudioObjectGetPropertyData(dev, &addr, 0, nil, &size, &running)
    return err == noErr && running != 0
}

setvbuf(stdout, nil, _IOLBF, 0)
var last: Bool? = nil
while true {
    let now = isRunning(defaultInputDevice())
    if now != last {
        print(now ? "1" : "0")
        last = now
    }
    Thread.sleep(forTimeInterval: 0.5)
}
