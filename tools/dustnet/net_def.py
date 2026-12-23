import jax, jax.numpy as jnp, numpy as np
CH=[16,32,48,64]
def he(k,shape):  # HWIO
    fan=shape[0]*shape[1]*shape[2]; return jax.random.normal(k,shape)*np.sqrt(2/fan)
def init(key):
    p={}; ks=iter(jax.random.split(key,64)); cin=3
    for i,c in enumerate(CH):
        p[f'e{i}a']=(he(next(ks),(3,3,cin,c)),jnp.zeros(c)); p[f'e{i}b']=(he(next(ks),(3,3,c,c)),jnp.zeros(c)); cin=c
    for i in range(len(CH)-2,-1,-1):
        c=CH[i]; p[f'd{i}a']=(he(next(ks),(3,3,CH[i+1]+c,c)),jnp.zeros(c)); p[f'd{i}b']=(he(next(ks),(3,3,c,c)),jnp.zeros(c))
    p['out']=(he(next(ks),(1,1,CH[0],1))*0.1,jnp.full(1,-4.0))
    return p
def conv(x,wb,relu=True):
    w,b=wb; y=jax.lax.conv_general_dilated(x,w,(1,1),'SAME',dimension_numbers=('NHWC','HWIO','NHWC'))+b
    return jax.nn.relu(y) if relu else y
def pool(x): return jax.lax.reduce_window(x,-jnp.inf,jax.lax.max,(1,2,2,1),(1,2,2,1),'VALID')
def up(x): return jnp.repeat(jnp.repeat(x,2,1),2,2)
def fwd(p,x):  # x: N,H,W,3 in [0,1]
    x=x-0.5; skips=[]
    for i in range(len(CH)):
        if i: x=pool(x)
        x=conv(conv(x,p[f'e{i}a']),p[f'e{i}b']); skips.append(x)
    for i in range(len(CH)-2,-1,-1):
        x=jnp.concatenate([up(x),skips[i]],-1); x=conv(conv(x,p[f'd{i}a']),p[f'd{i}b'])
    return conv(x,p['out'],False)[...,0]
