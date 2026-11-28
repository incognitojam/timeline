import CryptoKit
import Foundation

extension ServicePayloadCrypto {
    // `publicKey` is the base64 raw Ed25519 key from service-payload-key.ts.
    static func cryptoKit(publicKey: String) throws -> ServicePayloadCrypto {
        guard let raw = Data(base64Encoded: publicKey),
              let key = try? Curve25519.Signing.PublicKey(rawRepresentation: raw) else {
            throw ServicePayloadError("\(servicePayloadPublicKeyName) is not a base64 Ed25519 public key.")
        }
        return ServicePayloadCrypto(
            verify: { signature, message in key.isValidSignature(signature, for: message) },
            sha256: { data in SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }
        )
    }
}
