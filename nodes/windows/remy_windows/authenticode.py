"""Read the leaf publisher from the signature Windows actually verified."""

from __future__ import annotations

import ctypes as c
from ctypes import wintypes as w
from pathlib import Path
from uuid import UUID

from cryptography import x509

GENERIC_VERIFY_V2 = UUID("00aac56b-cd44-11d0-8cc2-00c04fc295ee")
WTD_UI_NONE = 2
WTD_CHOICE_FILE = 1
WTD_STATEACTION_VERIFY = 1
WTD_STATEACTION_CLOSE = 2
WTD_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT = 0x80
WTD_DISABLE_MD2_MD4 = 0x2000


class _FileInfo(c.Structure):
    _fields_ = [("cbStruct", w.DWORD), ("pcwszFilePath", w.LPCWSTR), ("hFile", w.HANDLE),
                ("pgKnownSubject", c.c_void_p)]


class _TrustData(c.Structure):
    _fields_ = [
        ("cbStruct", w.DWORD), ("pPolicyCallbackData", c.c_void_p), ("pSIPClientData", c.c_void_p),
        ("dwUIChoice", w.DWORD), ("fdwRevocationChecks", w.DWORD), ("dwUnionChoice", w.DWORD),
        ("pFile", c.POINTER(_FileInfo)), ("dwStateAction", w.DWORD), ("hWVTStateData", w.HANDLE),
        ("pwszURLReference", w.LPCWSTR), ("dwProvFlags", w.DWORD), ("dwUIContext", w.DWORD),
        ("pSignatureSettings", c.c_void_p),
    ]


class _CertContext(c.Structure):
    _fields_ = [("dwCertEncodingType", w.DWORD), ("pbCertEncoded", c.c_void_p), ("cbCertEncoded", w.DWORD)]


class _ProviderCert(c.Structure):
    _fields_ = [("cbStruct", w.DWORD), ("pCert", c.POINTER(_CertContext))]


def publisher(path: Path) -> x509.Name | None:
    trust = c.WinDLL("wintrust.dll", winmode=0x800)
    verify = trust.WinVerifyTrust
    verify.argtypes = [w.HWND, c.c_void_p, c.POINTER(_TrustData)]
    verify.restype = w.LONG
    provider = trust.WTHelperProvDataFromStateData
    provider.argtypes, provider.restype = [w.HANDLE], c.c_void_p
    signer = trust.WTHelperGetProvSignerFromChain
    signer.argtypes, signer.restype = [c.c_void_p, w.DWORD, w.BOOL, w.DWORD], c.c_void_p
    certificate = trust.WTHelperGetProvCertFromChain
    certificate.argtypes, certificate.restype = [c.c_void_p, w.DWORD], c.POINTER(_ProviderCert)

    action = (c.c_byte * 16).from_buffer_copy(GENERIC_VERIFY_V2.bytes_le)
    file = _FileInfo(c.sizeof(_FileInfo), str(path))
    data = _TrustData(cbStruct=c.sizeof(_TrustData), dwUIChoice=WTD_UI_NONE, dwUnionChoice=WTD_CHOICE_FILE,
                      pFile=c.pointer(file), dwStateAction=WTD_STATEACTION_VERIFY,
                      dwProvFlags=WTD_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT | WTD_DISABLE_MD2_MD4)
    try:
        if verify(w.HWND(-1), action, c.byref(data)) != 0 or not data.hWVTStateData:
            return None
        state = provider(data.hWVTStateData)
        chain = signer(state, 0, False, 0) if state else None
        leaf = certificate(chain, 0) if chain else None
        if not leaf or not leaf.contents.pCert:
            return None
        context = leaf.contents.pCert.contents
        subject = x509.load_der_x509_certificate(c.string_at(context.pbCertEncoded, context.cbCertEncoded)).subject
        return subject if len(subject) else None
    finally:
        data.dwStateAction = WTD_STATEACTION_CLOSE
        verify(w.HWND(-1), action, c.byref(data))
