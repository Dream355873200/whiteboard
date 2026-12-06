// Package auth provides room password hashing and verification.
//
// Design notes (thesis: access control without an account system):
//   - Passwords are never stored in plaintext; each room stores "s1$<salt>$<sha256>".
//   - Verification uses constant-time comparison to avoid timing side channels.
//   - "Knowing the room password" is the ownership credential: joining,
//     changing/removing the password, and deleting the room all require it.
package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"errors"
	"fmt"
	"strings"
)

// ErrWrongPassword reports that a supplied password does not match the room's.
var ErrWrongPassword = errors.New("房间密码错误")

// ErrEmptyPassword reports that a required password was not supplied.
var ErrEmptyPassword = errors.New("请输入房间密码")

const hashScheme = "s1" // versioned digest marker: s1$<hex-salt>$<hex-hash>

// MaxPasswordLength caps input size to bound hashing cost and storage.
const MaxPasswordLength = 64

// NewSalt returns a hex-encoded 16-byte random salt.
func NewSalt() (string, error) {
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("generate salt: %w", err)
	}
	return hexEncode(buf), nil
}

// HashNewPassword generates a fresh random salt and returns the stored digest.
func HashNewPassword(password string) (string, error) {
	salt, err := NewSalt()
	if err != nil {
		return "", err
	}
	return HashPassword(password, salt), nil
}

// HashPassword derives the stored digest "s1$<salt>$<hash>" for password+salt.
func HashPassword(password, salt string) string {
	sum := sha256.Sum256([]byte(salt + ":" + password))
	return hashScheme + "$" + salt + "$" + hexEncode(sum[:])
}

// VerifyPassword checks password against a stored digest in constant time.
func VerifyPassword(password, stored string) bool {
	parts := strings.Split(stored, "$")
	if len(parts) != 3 || parts[0] != hashScheme || parts[1] == "" {
		return false
	}
	expected := HashPassword(password, parts[1])
	return subtle.ConstantTimeCompare([]byte(expected), []byte(stored)) == 1
}

func hexEncode(b []byte) string {
	const digits = "0123456789abcdef"
	out := make([]byte, 0, len(b)*2)
	for _, v := range b {
		out = append(out, digits[v>>4], digits[v&0x0f])
	}
	return string(out)
}
