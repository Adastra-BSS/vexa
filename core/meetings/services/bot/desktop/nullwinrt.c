/*
 * A WinRT component that answers "no" to everything, for runtime classes Wine does not ship.
 *
 * Teams asks Windows.System.Profile.WindowsIntegrityPolicy whether the machine runs in S mode from
 * a noexcept function, so a missing class terminates the process. One factory object stands in for
 * any class registered to this DLL: it accepts every interface id, and every method past
 * IInspectable returns S_OK without touching its out-parameters. C++/WinRT callers zero-initialise
 * those, so booleans read false and event tokens read 0.
 */
#include <windows.h>

typedef struct factory { const void *const *vtbl; } factory;

static HRESULT WINAPI query_interface(factory *self, REFIID iid, void **out)
{
    *out = self;
    return S_OK;
}

static ULONG WINAPI add_ref(factory *self) { return 2; }
static ULONG WINAPI release(factory *self) { return 1; }

static HRESULT WINAPI get_iids(factory *self, ULONG *count, IID **iids)
{
    *count = 0;
    *iids = NULL;
    return S_OK;
}

static HRESULT WINAPI get_runtime_class_name(factory *self, void **name)
{
    *name = NULL;
    return S_OK;
}

static HRESULT WINAPI get_trust_level(factory *self, int *level)
{
    *level = 0;
    return S_OK;
}

static HRESULT WINAPI nothing(void) { return S_OK; }

static const void *const vtbl[] = {
    query_interface, add_ref, release, get_iids, get_runtime_class_name, get_trust_level,
    nothing, nothing, nothing, nothing, nothing, nothing, nothing, nothing,
    nothing, nothing, nothing, nothing, nothing, nothing, nothing, nothing,
};
static factory the_factory = { vtbl };

HRESULT WINAPI DllGetActivationFactory(void *class_id, void **out)
{
    *out = &the_factory;
    return S_OK;
}

HRESULT WINAPI DllCanUnloadNow(void) { return S_FALSE; }

BOOL WINAPI DllMain(HINSTANCE instance, DWORD reason, void *reserved) { return TRUE; }
