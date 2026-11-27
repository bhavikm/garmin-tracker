import CoreBluetooth
import GarminStatsCore
import os

/// Connects to the first nearby sensor advertising the standard Bluetooth Heart Rate
/// service (a Garmin watch with Broadcast Heart Rate on, or a chest strap) and streams
/// its measurements. Delegate callbacks arrive on the main queue.
final class LiveHeartRateMonitor: NSObject, CBCentralManagerDelegate, CBPeripheralDelegate {
    enum Event {
        case found(String?)
        case sample(HeartRateSample)
        case disconnected
        case unavailable(LiveHeartRateSession.EndReason)
    }

    static let service = CBUUID(string: "180D")
    static let measurement = CBUUID(string: "2A37")
    /// Logs connection steps only, never readings.
    static let log = Logger(subsystem: AppController.bundleID, category: "live-heart-rate")

    var onEvent: ((Event) -> Void)?
    private var central: CBCentralManager?
    private var peripheral: CBPeripheral?
    private var wanted = false

    func start() {
        wanted = true
        if let central {
            if central.state == .poweredOn { connectOrScan() }
        } else {
            // Creating the manager triggers the one-time Bluetooth permission prompt.
            central = CBCentralManager(delegate: self, queue: .main)
        }
    }

    func stop() {
        wanted = false
        central?.stopScan()
        if let peripheral { central?.cancelPeripheralConnection(peripheral) }
        peripheral = nil
        Self.log.info("stopped")
    }

    /// Drops a connection that has gone silent so the normal reconnect path runs
    /// (disconnect → scan or reuse → connect → subscribe).
    func reconnect() {
        guard wanted, let peripheral else { return }
        Self.log.info("reconnecting a silent sensor")
        central?.cancelPeripheralConnection(peripheral)
    }

    private func connectOrScan() {
        guard wanted, let central, peripheral == nil else { return }
        // A sensor already connected to this Mac does not advertise; reuse it.
        if let known = central.retrieveConnectedPeripherals(withServices: [Self.service]).first {
            connect(known, name: known.name)
            return
        }
        Self.log.info("scanning")
        central.scanForPeripherals(withServices: [Self.service])
    }

    private func connect(_ target: CBPeripheral, name: String?) {
        central?.stopScan()
        peripheral = target
        target.delegate = self
        Self.log.info("connecting")
        onEvent?(.found(name ?? target.name))
        central?.connect(target)
    }

    // MARK: CBCentralManagerDelegate

    func centralManagerDidUpdateState(_ central: CBCentralManager) {
        Self.log.info("bluetooth state \(central.state.rawValue, privacy: .public)")
        switch central.state {
        case .poweredOn: connectOrScan()
        case .poweredOff: if wanted { onEvent?(.unavailable(.bluetoothOff)) }
        case .unauthorized: if wanted { onEvent?(.unavailable(.bluetoothDenied)) }
        case .unsupported: if wanted { onEvent?(.unavailable(.unsupported)) }
        default: break
        }
    }

    func centralManager(_ central: CBCentralManager, didDiscover peripheral: CBPeripheral,
                        advertisementData: [String: Any], rssi RSSI: NSNumber) {
        guard wanted, self.peripheral == nil else { return }
        connect(peripheral, name: advertisementData[CBAdvertisementDataLocalNameKey] as? String)
    }

    func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        Self.log.info("connected")
        peripheral.discoverServices([Self.service])
    }

    func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral,
                        error: Error?) {
        dropped(peripheral)
    }

    func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral,
                        error: Error?) {
        dropped(peripheral)
    }

    private func dropped(_ lost: CBPeripheral) {
        guard lost == peripheral else { return }
        Self.log.info("disconnected")
        peripheral = nil
        onEvent?(.disconnected)
        // Keep looking until the session ends (the watch may resume broadcasting).
        connectOrScan()
    }

    // MARK: CBPeripheralDelegate

    func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
        guard let service = peripheral.services?.first(where: { $0.uuid == Self.service }) else {
            central?.cancelPeripheralConnection(peripheral)
            return
        }
        peripheral.discoverCharacteristics([Self.measurement], for: service)
    }

    func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService,
                    error: Error?) {
        guard let characteristic = service.characteristics?.first(where: { $0.uuid == Self.measurement }) else {
            central?.cancelPeripheralConnection(peripheral)
            return
        }
        Self.log.info("subscribing")
        peripheral.setNotifyValue(true, for: characteristic)
    }

    func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic,
                    error: Error?) {
        guard wanted, characteristic.uuid == Self.measurement, let data = characteristic.value,
              let sample = HeartRateMeasurement.parse(data) else { return }
        onEvent?(.sample(sample))
    }
}
